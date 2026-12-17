// Letter audio (public/audio/*.mp3) — browser only.
import { LETTERS } from '@/lib/game'

const preloadCache: HTMLAudioElement[] = []
let audioUnlocked = false

export function speakLetter(letter: string) {
  if (typeof window === 'undefined') return
  if (!(LETTERS as readonly string[]).includes(letter)) return
  const audio = new Audio(`/audio/${letter}.mp3`)
  audio.play().catch(() => {})
}

export function preloadAudio() {
  if (typeof window === 'undefined' || preloadCache.length > 0) return
  LETTERS.forEach((l) => {
    const a = new Audio(`/audio/${l}.mp3`)
    a.preload = 'auto'
    preloadCache.push(a)
  })
}

export function unlockAudio() {
  if (typeof window === 'undefined' || audioUnlocked) return
  audioUnlocked = true
  const a = new Audio('/audio/C.mp3')
  a.volume = 0.01
  a.play().then(() => { a.pause() }).catch(() => {})
}
