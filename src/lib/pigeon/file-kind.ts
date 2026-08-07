// Ported from pigeon (internal, gitlab.pitchblackcompany.com/operations/infrastructure/pigeon) core/ui/src/lib/util/file-kind.js — internal-use license.
//
// Goal #276: filename → file-kind classification for the file browser's
// typed icons. Pure lookup so the mapping is unit-testable and the component
// just switches on the returned kind.
//
// Kinds: 'image' | 'video' | 'audio' | 'archive' | 'code' | 'doc' | 'file'
// (directories/symlinks are decided by entry flags before this is consulted).

export type FileKind = 'image' | 'video' | 'audio' | 'archive' | 'code' | 'doc' | 'file'

const KIND_BY_EXT: Record<string, FileKind> = {
    // stills / plates
    exr: 'image', dpx: 'image', png: 'image', jpg: 'image', jpeg: 'image',
    tif: 'image', tiff: 'image', psd: 'image', gif: 'image', webp: 'image',
    svg: 'image', hdr: 'image', tga: 'image',
    // moving picture
    mov: 'video', mp4: 'video', mxf: 'video', avi: 'video', mkv: 'video',
    webm: 'video', m4v: 'video', prores: 'video', r3d: 'video', braw: 'video',
    // audio
    wav: 'audio', aif: 'audio', aiff: 'audio', mp3: 'audio', flac: 'audio',
    ogg: 'audio', m4a: 'audio',
    // archives
    tar: 'archive', zip: 'archive', gz: 'archive', tgz: 'archive',
    bz2: 'archive', xz: 'archive', zst: 'archive', '7z': 'archive', rar: 'archive',
    // code / config / pipeline
    nk: 'code', py: 'code', sh: 'code', js: 'code', ts: 'code', go: 'code',
    json: 'code', yaml: 'code', yml: 'code', toml: 'code', xml: 'code',
    cube: 'code', lut: 'code', usd: 'code', usda: 'code', mel: 'code',
    // documents
    txt: 'doc', md: 'doc', pdf: 'doc', csv: 'doc', doc: 'doc', docx: 'doc',
    xls: 'doc', xlsx: 'doc', rtf: 'doc', edl: 'doc', ale: 'doc',
}

export function fileKind(name: string | null | undefined): FileKind {
    if (!name) return 'file'
    const dot = name.lastIndexOf('.')
    if (dot <= 0 || dot === name.length - 1) return 'file' // no ext / dotfile / trailing dot
    const ext = name.slice(dot + 1).toLowerCase()
    return KIND_BY_EXT[ext] || 'file'
}
