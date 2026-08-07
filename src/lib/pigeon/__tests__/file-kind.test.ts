import { describe, it, expect } from 'vitest'
import { fileKind } from '../file-kind'

describe('fileKind', () => {
    it('classifies VFX stills and plates as image', () => {
        expect(fileKind('SLM_101_0040.1001.exr')).toBe('image')
        expect(fileKind('plate.dpx')).toBe('image')
        expect(fileKind('ref.PNG')).toBe('image') // case-insensitive
    })

    it('classifies moving picture as video', () => {
        expect(fileKind('cut_r4.mov')).toBe('video')
        expect(fileKind('comp_v012.mp4')).toBe('video')
        expect(fileKind('master.mxf')).toBe('video')
    })

    it('classifies audio, archives, code and docs', () => {
        expect(fileKind('scratch_mix.wav')).toBe('audio')
        expect(fileKind('delivery.tar')).toBe('archive')
        expect(fileKind('delivery.tar.gz')).toBe('archive') // last ext wins
        expect(fileKind('comp_v012.nk')).toBe('code')
        expect(fileKind('shared_lut.cube')).toBe('code')
        expect(fileKind('shotlist.csv')).toBe('doc')
        expect(fileKind('lineup.pdf')).toBe('doc')
    })

    it('falls back to generic file', () => {
        expect(fileKind('README')).toBe('file')       // no extension
        expect(fileKind('archive.unknownext')).toBe('file')
        expect(fileKind('')).toBe('file')
        expect(fileKind(null)).toBe('file')
    })

    it('does not treat dotfiles as extensions', () => {
        expect(fileKind('.DS_Store')).toBe('file')
        expect(fileKind('.gitignore')).toBe('file')
        expect(fileKind('trailingdot.')).toBe('file')
    })
})
