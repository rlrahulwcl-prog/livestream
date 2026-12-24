// `offline`: nothing is streamed to the server
// `starting-preview`/`preview`: the stream is only visible by the owner of the live
// `going-live`/`live`: the stream is (or is about to be) visible by the viewers of the live
export type LiveVideoPreviewStatus = 'offline' | 'starting-preview' | 'preview' | 'going-live' | 'live'

export interface LiveVideoPreview {
  permanentLive: boolean
  previewBeforeLive: boolean

  // The owner clicked on "Go live": the next streams are directly visible by the viewers, until the owner goes back to preview
  onAir: boolean

  status: LiveVideoPreviewStatus

  // The preview playlist can be played
  playable: boolean
  // The server cannot generate the preview, but the owner can still go live
  failed: boolean
}
