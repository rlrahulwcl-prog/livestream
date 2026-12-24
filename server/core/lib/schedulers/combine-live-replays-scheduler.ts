import { createLogger } from '@server/helpers/logger.js'
import { SCHEDULER_INTERVALS_MS, VIDEO_LIVE } from '@server/initializers/constants.js'
import { VideoLiveSessionModel } from '@server/models/video/video-live-session.js'
import { VideoModel } from '@server/models/video/video.js'
import { combinePendingReplays } from '../live/live-combined-replay.js'
import { AbstractScheduler } from './abstract-scheduler.js'

const logger = createLogger('schedulers', 'live')

// Publish the combined replay of permanent lives their owner forgot to finish
export class CombineLiveReplaysScheduler extends AbstractScheduler {
  private static instance: AbstractScheduler

  protected schedulerIntervalMs = SCHEDULER_INTERVALS_MS.COMBINE_LIVE_REPLAYS

  private constructor () {
    super({ randomRunOnEnable: false })
  }

  protected async internalExecute () {
    const liveIds = await VideoLiveSessionModel.listLiveIdsWithOutdatedPendingReplays(VIDEO_LIVE.COMBINE_REPLAYS_DELAY)

    for (const liveId of liveIds) {
      try {
        const video = await VideoModel.load(liveId)
        if (!video) continue

        logger.info('Live %s has not been finished by its owner, combining its replays.', video.uuid)

        await combinePendingReplays(video)
      } catch (err) {
        logger.error('Cannot combine replays of live %d.', liveId, { err })
      }
    }
  }

  static get Instance () {
    return this.instance || (this.instance = new this())
  }
}
