exports.repo = "hugo529100/hfs-Tiles-plus"
exports.version = 2.6
exports.description = "Improves sorted views by showing time or extension instead of size, adds a Shooting time sort, and remembers tile size per folder (tile mode memory merged from Hotkey; formerly Short-plus)"
exports.apiRequired = 9.6
exports.frontend_js = "main.js"

// ==================== Backend: shooting time ====================
// The Shooting time sort is derived, not read from a single filesystem field:
//   - a timestamp embedded in the filename (the camera/video naming and archived photos);
//   - otherwise, photo EXIF DateTimeOriginal, or MP4/MOV movie-header creation time;
//   - otherwise, modified time, then creation time.
// Nothing is written to the files. Results are cached per source path and rejected
// as soon as the file's size or timestamps change.

const fs = require('fs')
const fsp = fs.promises
const path = require('path')

let pluginApi = null
exports.init = api => {
    pluginApi = api
}

function getPluginConfig(key) {
    try {
        return pluginApi && typeof pluginApi.getConfig === 'function' ? pluginApi.getConfig(key) : undefined
    }
    catch (e) {
        return undefined
    }
}

function shootingSortEnabled() {
    return getPluginConfig('enableEnhancedSorting') !== false
        && getPluginConfig('enableShootingTimeSort') !== false
}

function toMillis(value) {
    if (value === null || value === undefined || value === '') return null
    if (value instanceof Date) {
        const t = value.getTime()
        return isFinite(t) ? t : null
    }
    if (typeof value === 'number') return isFinite(value) ? value : null
    const t = Date.parse(String(value))
    return isFinite(t) ? t : null
}

function makeLocalTime(year, month, day, hour = 0, minute = 0, second = 0, millisecond = 0) {
    year = Number(year); month = Number(month); day = Number(day)
    hour = Number(hour); minute = Number(minute); second = Number(second); millisecond = Number(millisecond)
    if (!Number.isInteger(year) || year < 1900 || year > 2100) return null
    if (!(month >= 1 && month <= 12 && day >= 1 && day <= 31
        && hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59
        && second >= 0 && second <= 59
        && millisecond >= 0 && millisecond <= 999)) return null
    const d = new Date(year, month - 1, day, hour, minute, second, millisecond)
    if (d.getFullYear() !== year || d.getMonth() !== month - 1 || d.getDate() !== day
        || d.getHours() !== hour || d.getMinutes() !== minute || d.getSeconds() !== second
        || d.getMilliseconds() !== millisecond) return null
    return d.getTime()
}

function sameLocalDate(a, b) {
    const da = new Date(a)
    const db = new Date(b)
    return da.getFullYear() === db.getFullYear()
        && da.getMonth() === db.getMonth()
        && da.getDate() === db.getDate()
}

// Date-only values are combined with the time-of-day from the matching mtime
// (or matching embedded metadata) so videos recorded on the same day keep their order.
function combineDateAndTimeOfDay(dayMs, timeMs) {
    const day = new Date(dayMs)
    const time = new Date(timeMs)
    return makeLocalTime(day.getFullYear(), day.getMonth() + 1, day.getDate(),
        time.getHours(), time.getMinutes(), time.getSeconds(), time.getMilliseconds())
}

function yearFromTwoDigits(yy) {
    return yy >= 70 ? 1900 + yy : 2000 + yy
}

const filenameDateTimePatterns = [
    // 2018-03-10 222149 or 2018-03-10 222149.jpg
    /(\d{4})-(\d{2})-(\d{2})[ T](\d{2})(\d{2})(\d{2})(?:\D|$)/,
    // 2018-03-10 22:21:49, 2018-03-10_22-21-49, 2018-03-10T22:21:49
    /(\d{4})[-_](\d{2})[-_](\d{2})[ _T-](\d{2})[-:](\d{2})[-:](\d{2})(?:\D|$)/,
    // 20250130_212607
    /(?:^|\D)(\d{4})(\d{2})(\d{2})[_-](\d{2})(\d{2})(\d{2})(?:\D|$)/,
    // VID_20250130_212607
    /(?:^|\D)VID[_-]?(\d{4})(\d{2})(\d{2})[_-](\d{2})(\d{2})(\d{2})(?:\D|$)/i,
    // IMG_20250130_212607
    /(?:^|\D)IMG[_-]?(\d{4})(\d{2})(\d{2})[_-](\d{2})(\d{2})(\d{2})(?:\D|$)/i,
]

const filenameDatePatterns = [
    // 2018-03-10
    { re: /(?:^|\D)(\d{4})-(\d{2})-(\d{2})(?:\D|$)/, twoDigitYear: false },
    // 20180310
    { re: /(?:^|\D)(\d{4})(\d{2})(\d{2})(?:\D|$)/, twoDigitYear: false },
    // A001C00477_251122_A4M8.MP4
    { re: /[_-](\d{2})(\d{2})(\d{2})(?=$|[_.-])/, twoDigitYear: true },
]

function parseFilenameSequence(name) {
    if (!name) return null
    let base = String(name).replace(/[\\/]+$/, '')
    base = base.replace(/\.[^.]*$/, '') // drop the last extension
    const m = /^(.*?)(\d+)(?:\s*\((\d+)\))?$/.exec(base)
    if (!m) return null
    const prefix = m[1] || ''
    // ".9" in Android's ".9.png" is a file-type marker, not a sequence number.
    if (prefix.endsWith('.')) return null
    return {
        prefix: prefix.toLowerCase(),
        number: m[2],
        duplicate: m[3] || '',
    }
}

function parseFilenameTime(name) {
    if (!name) return null
    const base = String(name).replace(/[\\/]+$/, '')
    for (const re of filenameDateTimePatterns) {
        const m = re.exec(base)
        if (!m) continue
        const ms = makeLocalTime(m[1], m[2], m[3], m[4], m[5], m[6], 0)
        if (ms !== null) return { ms, hasTime: true }
    }
    const epoch = /(?:^|[_-])mmexport(\d{13})(?:\D|$)/i.exec(base)
    if (epoch) {
        const ms = Number(epoch[1])
        if (isFinite(ms) && ms > Date.UTC(2000, 0, 1) && ms < Date.UTC(2100, 0, 1))
            return { ms, hasTime: true }
    }
    for (const p of filenameDatePatterns) {
        const m = p.re.exec(base)
        if (!m) continue
        const year = p.twoDigitYear ? yearFromTwoDigits(Number(m[1])) : Number(m[1])
        const ms = makeLocalTime(year, m[2], m[3], 0, 0, 0, 0)
        if (ms !== null) return { ms, hasTime: false }
    }
    return null
}

// ---------- EXIF (JPEG/PNG/TIFF) ----------

const EXIF_HEAD_BYTES = 128 * 1024

async function readHead(file, length) {
    const handle = await fsp.open(file, 'r')
    try {
        const buf = Buffer.allocUnsafe(length)
        const { bytesRead } = await handle.read(buf, 0, length, 0)
        return buf.subarray(0, bytesRead)
    }
    finally {
        await handle.close()
    }
}

function exifTiffFromHead(buf) {
    if (!buf || buf.length < 4) return null
    // JPEG: find the APP1 Exif segment.
    if (buf[0] === 0xFF && buf[1] === 0xD8) {
        let offset = 2
        while (offset + 4 <= buf.length) {
            if (buf[offset] !== 0xFF) {
                offset++
                continue
            }
            let marker = buf[offset + 1]
            if (marker === 0xFF) {
                offset++
                continue
            }
            if (marker === 0x01 || (marker >= 0xD0 && marker <= 0xD8)) {
                offset += 2
                continue
            }
            if (marker === 0xDA || marker === 0xD9) break
            const length = buf.readUInt16BE(offset + 2)
            if (length < 2) break
            const dataStart = offset + 4
            const dataEnd = offset + 2 + length
            if (marker === 0xE1 && dataEnd <= buf.length
                && buf.length >= dataStart + 6
                && buf[dataStart] === 0x45 && buf[dataStart + 1] === 0x78
                && buf[dataStart + 2] === 0x69 && buf[dataStart + 3] === 0x66
                && buf[dataStart + 4] === 0 && buf[dataStart + 5] === 0)
                return buf.subarray(dataStart + 6, dataEnd)
            offset = dataEnd
        }
        return null
    }
    // PNG: the eXIf chunk carries the same TIFF structure.
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) {
        let offset = 8
        while (offset + 12 <= buf.length) {
            const length = buf.readUInt32BE(offset)
            const type = buf.toString('ascii', offset + 4, offset + 8)
            const dataStart = offset + 8
            if (type === 'eXIf')
                return buf.subarray(dataStart, Math.min(dataStart + length, buf.length))
            if (type === 'IEND') break
            offset = dataStart + length + 4
        }
        return null
    }
    // TIFF/CR2/other TIFF-based file.
    if ((buf[0] === 0x49 && buf[1] === 0x49) || (buf[0] === 0x4D && buf[1] === 0x4D))
        return buf
    return null
}

function parseExifDateString(value) {
    if (!value) return null
    const m = /^(\d{4})[:\-](\d{2})[:\-](\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(String(value).trim())
    if (!m) return null
    return makeLocalTime(m[1], m[2], m[3], m[4], m[5], m[6], 0)
}

function readTiffExifDate(tiff) {
    if (!Buffer.isBuffer(tiff) || tiff.length < 8) return null
    const littleEndian = tiff[0] === 0x49 && tiff[1] === 0x49
    if (!littleEndian && !(tiff[0] === 0x4D && tiff[1] === 0x4D)) return null
    const u16 = offset => littleEndian ? tiff.readUInt16LE(offset) : tiff.readUInt16BE(offset)
    const u32 = offset => littleEndian ? tiff.readUInt32LE(offset) : tiff.readUInt32BE(offset)
    if (u16(2) !== 0x2A) return null

    const dates = {}
    function readIfd(offset) {
        if (!Number.isInteger(offset) || offset < 8 || offset + 2 > tiff.length) return null
        const count = u16(offset)
        const end = offset + 2 + count * 12
        if (end > tiff.length) return null
        let exifIfd = null
        for (let i = 0; i < count; i++) {
            const p = offset + 2 + i * 12
            const tag = u16(p)
            const type = u16(p + 2)
            const countValue = u32(p + 4)
            const valuePosition = p + 8
            if (tag === 0x8769 && type === 4 && countValue === 1) {
                exifIfd = u32(valuePosition)
                continue
            }
            if (tag !== 0x0132 && tag !== 0x9003 && tag !== 0x9004) continue
            if (type !== 2 || countValue < 1) continue
            let start = valuePosition
            if (countValue > 4) start = u32(valuePosition)
            if (start + countValue > tiff.length) continue
            let value = tiff.toString('latin1', start, start + countValue)
            const zero = value.indexOf('\0')
            if (zero !== -1) value = value.slice(0, zero)
            value = value.trim()
            if (!value) continue
            if (tag === 0x9003) dates.original = value
            else if (tag === 0x9004) dates.digitized = value
            else if (!dates.datetime) dates.datetime = value
        }
        return exifIfd
    }

    const ifd0 = u32(4)
    const exifIfd = readIfd(ifd0)
    if (exifIfd) readIfd(exifIfd)
    return parseExifDateString(dates.original)
        ?? parseExifDateString(dates.digitized)
        ?? parseExifDateString(dates.datetime)
}

async function readExifMs(file) {
    try {
        const head = await readHead(file, EXIF_HEAD_BYTES)
        const tiff = exifTiffFromHead(head)
        return tiff ? readTiffExifDate(tiff) : null
    }
    catch (e) {
        return null
    }
}

// ---------- MP4/MOV movie-header creation time ----------

function findMvhdCreationMs(payload) {
    let pos = 0
    while (pos + 8 <= payload.length) {
        let size = payload.readUInt32BE(pos)
        const type = payload.toString('ascii', pos + 4, pos + 8)
        let headerSize = 8
        if (size === 1) {
            if (pos + 16 > payload.length) break
            const big = payload.readBigUInt64BE(pos + 8)
            if (big > BigInt(Number.MAX_SAFE_INTEGER)) break
            size = Number(big)
            headerSize = 16
        }
        else if (size === 0) {
            size = payload.length - pos
        }
        if (size < headerSize) break
        if (type === 'mvhd') {
            const bodyStart = pos + headerSize
            const bodyEnd = Math.min(pos + size, payload.length)
            if (bodyEnd - bodyStart < 8) return null
            const version = payload[bodyStart]
            let seconds
            if (version === 1) {
                if (bodyEnd - bodyStart < 12) return null
                const big = payload.readBigUInt64BE(bodyStart + 4)
                if (big > BigInt(Number.MAX_SAFE_INTEGER)) return null
                seconds = Number(big)
            }
            else {
                seconds = payload.readUInt32BE(bodyStart + 4)
            }
            if (!seconds) return null
            // QuickTime/MP4 timestamps count seconds since 1904-01-01 UTC.
            const ms = (seconds - 2082844800) * 1000
            if (ms > Date.UTC(1980, 0, 1) && ms < Date.UTC(2100, 0, 1)) return ms
            return null
        }
        pos += size
    }
    return null
}

async function readMp4CreationMs(file) {
    let handle
    try {
        handle = await fsp.open(file, 'r')
        const stat = await handle.stat()
        const fileSize = stat.size
        let offset = 0
        for (let guard = 0; offset + 8 <= fileSize && guard < 10000; guard++) {
            const head = Buffer.allocUnsafe(16)
            const { bytesRead } = await handle.read(head, 0, 16, offset)
            if (bytesRead < 8) break
            let size = head.readUInt32BE(0)
            const type = head.toString('ascii', 4, 8)
            let headerSize = 8
            if (size === 1) {
                if (bytesRead < 16) break
                const big = head.readBigUInt64BE(8)
                if (big > BigInt(Number.MAX_SAFE_INTEGER)) break
                size = Number(big)
                headerSize = 16
            }
            else if (size === 0) {
                size = fileSize - offset
            }
            if (size < headerSize) break
            if (type === 'moov') {
                const readLength = Math.min(size - headerSize, 1024 * 1024)
                if (readLength <= 0) return null
                const payload = Buffer.allocUnsafe(readLength)
                const result = await handle.read(payload, 0, readLength, offset + headerSize)
                return findMvhdCreationMs(payload.subarray(0, result.bytesRead))
            }
            offset += size
        }
    }
    catch (e) {
        return null
    }
    finally {
        if (handle) {
            try { await handle.close() }
            catch (e) {}
        }
    }
    return null
}

const imageExtensions = new Set(['jpg', 'jpeg', 'jpe', 'jfif', 'tif', 'tiff', 'png'])
const videoExtensions = new Set(['mp4', 'm4v', 'mov', '3gp', '3g2'])

function isLocalSource(source) {
    return typeof source === 'string' && source.length > 0
        && !/^[a-z][a-z0-9+.-]*:\/\//i.test(source)
}

function resolveSourcePath(node) {
    if (!node) return ''
    const source = node.source
    if (isLocalSource(source)) return source
    return ''
}

async function resolveShot(entry, sourcePath, filename, isFolder) {
    const modified = toMillis(entry.m)
    const created = toMillis(entry.c)
    const ext = isFolder ? '' : path.extname(filename).slice(1).toLowerCase()
    const fromName = parseFilenameTime(filename)
    const sequence = fromName ? null : parseFilenameSequence(filename)
    const finish = (shot, source) => sequence
        ? { shot, source, shotSeq: sequence.number, shotSeqPrefix: sequence.prefix }
        : { shot, source }

    if (fromName) {
        if (fromName.hasTime) return finish(fromName.ms, 'filename')

        // The name carries a date but not a time. Prefer a time-of-day that
        // belongs to the same day, so files recorded with the same date keep order.
        if (modified !== null && sameLocalDate(modified, fromName.ms)) {
            const combined = combineDateAndTimeOfDay(fromName.ms, modified)
            if (combined !== null) return finish(combined, 'filename+mtime')
        }
        if (!isFolder && sourcePath) {
            if (imageExtensions.has(ext)) {
                const exif = await readExifMs(sourcePath)
                if (exif !== null && sameLocalDate(exif, fromName.ms))
                    return finish(exif, 'filename+exif')
            }
            else if (videoExtensions.has(ext)) {
                const video = await readMp4CreationMs(sourcePath)
                if (video !== null && sameLocalDate(video, fromName.ms))
                    return finish(video, 'filename+video')
            }
        }
        return finish(fromName.ms, 'filename')
    }

    if (!isFolder && sourcePath) {
        if (imageExtensions.has(ext)) {
            const exif = await readExifMs(sourcePath)
            if (exif !== null) return finish(exif, 'exif')
        }
        else if (videoExtensions.has(ext)) {
            const video = await readMp4CreationMs(sourcePath)
            if (video !== null) return finish(video, 'video')
        }
    }
    if (modified !== null) return finish(modified, 'mtime')
    if (created !== null) return finish(created, 'ctime')
    return null
}

// source path -> { stamp, result }
const shotCache = new Map()
const SHOT_CACHE_MAX = 20000

function cacheStamp(entry) {
    const m = entry.m instanceof Date ? entry.m.getTime() : (entry.m ?? '')
    const c = entry.c instanceof Date ? entry.c.getTime() : (entry.c ?? '')
    return `${entry.s ?? ''}|${m}|${c}`
}

exports.onDirEntry = async ({ entry, node }) => {
    if (!entry || !shootingSortEnabled()) return
    const sourcePath = resolveSourcePath(node)
    const isFolder = typeof entry.n === 'string' && entry.n.endsWith('/')
    let filename = ''
    if (sourcePath) {
        const withoutTrailing = sourcePath.replace(/[\\/]+$/, '')
        filename = path.basename(withoutTrailing)
    }
    if (!filename)
        filename = String(entry.n || '').replace(/\/+$/, '').replace(/^.*[\\/]/, '')
    if (!filename) return

    try {
        let result = null
        if (sourcePath) {
            const stamp = cacheStamp(entry)
            const cached = shotCache.get(sourcePath)
            if (cached && cached.stamp === stamp) {
                result = cached.result
            }
            else {
                result = await resolveShot(entry, sourcePath, filename, isFolder)
                shotCache.set(sourcePath, { stamp, result })
                if (shotCache.size > SHOT_CACHE_MAX) {
                    let removed = 0
                    const target = Math.ceil(SHOT_CACHE_MAX / 5)
                    for (const key of shotCache.keys()) {
                        shotCache.delete(key)
                        if (++removed >= target) break
                    }
                }
            }
        }
        else {
            // Virtual node without a local source: filename and HFS timestamps are all we have.
            result = await resolveShot(entry, '', filename, isFolder)
        }
        if (result && typeof result.shot === 'number' && isFinite(result.shot)) {
            entry.shot = result.shot
            entry.shotSource = result.source
            if (result.shotSeq !== undefined) {
                entry.shotSeq = result.shotSeq
                entry.shotSeqPrefix = result.shotSeqPrefix
            }
        }
    }
    catch (e) {
        // Metadata must never break the listing.
    }
}

exports.config = {
    enableEnhancedSorting: {
        frontend: true,
        label: "Enable Enhanced Sorting UI",
        type: "boolean",
        defaultValue: true,
        helperText: "Core feature. When enabled, the size column is replaced with time / extension info based on the current sort. Disable to keep the native interface."
    },
    enableShootingTimeSort: {
        frontend: true,
        label: "Enable Shooting Time Sorting",
        type: "boolean",
        defaultValue: true,
        helperText: "Adds a Shooting time sort. It derives shooting time from the filename first (including date names and numbered series like IMG_0006), then photo EXIF DateTimeOriginal or video creation_time, then modified time and finally creation time. Files in a numbered series (IMG_0006, DSC_0007, ...) are ordered by that number. Files are never modified. Requires Enable Enhanced Sorting UI."
    },
    enableTileModeMemory: {
        frontend: true,
        label: "Enable Tile Mode Memory",
        type: "boolean",
        defaultValue: true,
        helperText: "Remember the tile size of every folder and restore it when the folder is opened again. Folders without a remembered value use HFS's own config.yaml tile_size. The Ctrl+0..9 tile shortcuts stay in the Hotkey plugin; this plugin owns the remembering. When disabled, no per-folder data is read or written."
    },
    expireHours: {
        frontend: true,
        label: "Memory Expiration (hours)",
        type: "number",
        min: 0,
        max: 8760,
        defaultValue: 24,
        helperText: "Records older than this will be removed. Set to 0 for no expiration."
    }
}
