import { VideoState } from '@peertube/peertube-models'
import { createLogger } from '@server/helpers/logger.js'
import { VideoLiveSessionModel } from '@server/models/video/video-live-session.js'
import { VideoModel } from '@server/models/video/video.js'
import { MVideo } from '@server/types/models/index.js'
import { scheduleVideoFederation } from '../activitypub/videos/index.js'
import { JobQueue } from '../job-queue/index.js'
import { PeerTubeSocket } from '../peertube-socket.js'
import { Hooks } from '../plugins/hooks.js'
import { LiveManager } from './live-manager.js'

const logger = createLogger('live')

// End a permanent live: its stream key is not accepted anymore, and its recordings are published in a single replay
// Returns false if the live is streaming
export async function finishPermanentLive (video: MVideo) {
  if (await VideoModel.endWaitingLive(video.id)) {
    logger.info('Live %s has been finished by its owner.', video.uuid)

    video.state = VideoState.LIVE_ENDED

    // A session may be starting, but the live is not published yet
    await LiveManager.Instance.stopSessionOfVideo({ videoUUID: video.uuid, error: null })

    PeerTubeSocket.Instance.sendVideoLiveNewState(video)
    scheduleVideoFederation({ video })
    Hooks.runAction('action:live.video.state.updated', { video })
  } else {
    const { state } = await VideoModel.load(video.id)

    if (state !== VideoState.LIVE_ENDED) return false
  }

  if (await VideoLiveSessionModel.countPendingReplays(video.id) !== 0) {
    await combinePendingReplays(video)
  }

  return true
}

// Create a single replay with the recordings of the sessions of a permanent live, that were kept since the last combined replay
export async function combinePendingReplays (video: Pick<MVideo, 'id' | 'uuid'>) {
  const liveSessionIds = await VideoLiveSessionModel.claimPendingReplays(video.id)

  if (liveSessionIds.length === 0) {
    logger.info('Replays of live %s are already being combined.', video.uuid)
    return
  }

  logger.info('Combining the replays of %d sessions of live %s.', liveSessionIds.length, video.uuid, { liveSessionIds })

  try {
    await JobQueue.Instance.createJob({
      type: 'video-live-combine-replays',
      payload: { videoUUID: video.uuid, liveSessionIds }
    })
  } catch (err) {
    await VideoLiveSessionModel.releasePendingReplays(liveSessionIds)

    throw err
  }
}
