# Sound stickers (.asticker)

Port of Mellow upstream's `asticker` (added 26-28 Nov 2026), made self-contained
so it runs on our deployed Mellow, which predates the upstream helpers it needs.

## How it works
Baileys has no protocol fields for sound stickers yet. On first use the bot
teaches Baileys' encoder the two fields Mellow upstream worked out:
`Message.audioStickerMessage` (field 134) and `StickerMessage.audioMessage`
(field 26). It then sends an animated sticker carrying an uploaded opus voice
note. The patch is idempotent and compatible with upstream's own copy.

## Commands (anyone allowed to use stickers)
| Do this | Result |
|---|---|
| reply to a **video/GIF with sound** → `.asticker` | sticker of the clip (first 15s, no crop) with its own sound |
| reply to a **voice note or song** → `.asticker` | saves that sound for you (1 hour) |
| then reply to a **sticker, image, or silent video** → `.asticker` | adds your saved sound |
| `.asticker 1:05` (while replying) | sound starts at 1:05 instead of the beginning |
| `.asticker saved` (reply to a video) | use your saved sound instead of the video's |
| `.asticker status` / `.asticker clear` | check / forget your saved sound |

### Options (mix in any order)
| Option | Effect |
|---|---|
| `crop` | fill the square (centre) instead of fitting the whole frame with transparent bars, which leaves a thin strip for landscape clips |
| `crop left` / `right` / `top` / `bottom` / `centre` | which part of the frame to keep |
| `crop bottom left` (any corner, any order) | just that corner: zooms to a quarter automatically |
| `2x` / `3x` / `zoom 2` | zoom in tighter (works with any position) |
| `crop 30% 80%` | exact spot: across, then down (0% = left/top, 100% = right/bottom). One % sets both |
| `fit` | whole frame with transparent bars (the default) |
| `1:05` | start picture and sound at 1:05 |
| `video 0:12` / `sound 1:05` | move just the picture / just the sound (e.g. visuals from one moment, the drop from another) |
| `8s` | length, 1-15 seconds |
| `saved` | use your saved sound on a video |

Example: `.asticker crop right video 0:12 sound 1:05 6s`. Crop also works when adding a saved sound to an
image. An existing sticker is already square, so crop is ignored for it.

Aliases: `.astick`, `.astik`, `.soundsticker`, `.ssticker`. Sounds are capped at 15s.
Inputs are capped at 30 MB. Each person's saved sound is kept separately.

## Server requirements
`ffmpeg` with libwebp and libopus on PATH (Mellow already uses ffmpeg). `ffprobe` is
optional; without it the bot just tries to extract the audio.

## Limits
- The bot can SEND sound stickers. Incoming ones still decode without their sound,
  because the patch only covers encoding.
- Older WhatsApp versions show the sticker without sound.

## Verification
- Crop checked with real ffmpeg on a red|blue landscape clip and a green/yellow portrait
  clip: fit pads, left = red, right = blue, top = green, bottom = yellow; start/length honoured.
  Four-colour clip: `crop bottom left` = only green, `top right` = only blue, `bottom right` = only yellow, `3x` centre = the meeting point.
- 54/54 tests pass.
- Real Baileys 7.0.0-rc14 encode check: fields 134 → sticker → audio at field 26, isAnimated set.
- Real ffmpeg run: 15s mono 48 kHz opus, 776 KB 512x512 animated WebP (225 frames) with
  pack EXIF, read back by libwebp. Start offset verified.
- Not sent to a live WhatsApp account.
