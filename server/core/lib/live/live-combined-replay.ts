import { createLogger } from '@server/helpers/logger.js'
import { VideoLiveSessionModel } from '@server/models/video/video-live-session.js'
import { MVideo } from '@server/types/models/index.js'
import { JobQueue } from '../job-queue/index.js'

const logger = createLogger('live')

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
