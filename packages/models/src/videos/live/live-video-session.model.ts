import { VideoPrivacyType } from '../video-privacy.enum.js'
import { LiveVideoErrorType } from './live-video-error.enum.js'

// `waiting`: the recording is kept until the live is finished
// `processing`: the recordings of the sessions are being combined
export type LiveVideoSessionCombineState = 'waiting' | 'processing'

export interface LiveVideoSession {
  id: number

  startDate: string
  endDate: string

  error: LiveVideoErrorType

  saveReplay: boolean
  endingProcessed: boolean

  replaySettings?: { privacy: VideoPrivacyType }

  // Null if the recording of this session is not waiting to be combined with other ones
  combineState: LiveVideoSessionCombineState | null

  replayVideo: {
    id: number
    uuid: string
    shortUUID: string
  }
}
