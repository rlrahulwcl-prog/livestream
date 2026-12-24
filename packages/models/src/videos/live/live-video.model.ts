import { VideoPrivacyType } from '../video-privacy.enum.js'
import { LiveVideoLatencyModeType } from './live-video-latency-mode.enum.js'
import { LiveVideoScheduleEdit } from './live-video-schedule.model.js'

export interface LiveVideo {
  // If owner
  rtmpUrl?: string
  rtmpsUrl?: string
  streamKey?: string

  // The stream is only visible by the owner until they click on "Go live"
  previewBeforeLive?: boolean
  // End if owner

  saveReplay: boolean
  replaySettings?: { privacy: VideoPrivacyType }
  permanentLive: boolean

  // Permanent lives only: publish a single replay for all the sessions, instead of a replay per session
  combineReplays: boolean

  latencyMode: LiveVideoLatencyModeType

  // In seconds, DVR is enabled if dvrWindow is > 0
  dvrWindow: number

  schedules: LiveVideoScheduleEdit[]
}
