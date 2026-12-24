import { LiveVideoSession, VideoState, type LiveVideoErrorType, type LiveVideoSessionCombineState } from '@peertube/peertube-models'
import { uuidToShort } from '@peertube/peertube-node-utils'
import { AttributesOnly } from '@peertube/peertube-typescript-utils'
import { MVideoLiveSession, MVideoLiveSessionReplay } from '@server/types/models/index.js'
import { FindOptions, Op, WhereOptions } from 'sequelize'
import {
  AllowNull,
  BeforeDestroy,
  BelongsTo,
  Column,
  CreatedAt,
  DataType,
  ForeignKey,
  Scopes,
  Table,
  UpdatedAt
} from 'sequelize-typescript'
import { VIDEO_LIVE } from '@server/initializers/constants.js'
import { getSort, SequelizeModel } from '../shared/index.js'
import { VideoLiveReplaySettingModel } from './video-live-replay-setting.js'
import { VideoModel } from './video.js'

export enum ScopeNames {
  WITH_REPLAY = 'WITH_REPLAY'
}

@Scopes(() => ({
  [ScopeNames.WITH_REPLAY]: {
    include: [
      {
        model: VideoModel.unscoped(),
        as: 'ReplayVideo',
        required: false
      },
      {
        model: VideoLiveReplaySettingModel,
        required: false
      }
    ]
  }
}))
@Table({
  tableName: 'videoLiveSession',
  indexes: [
    {
      // Not unique: sessions can be combined in the same replay
      fields: [ 'replayVideoId' ]
    },
    {
      fields: [ 'liveVideoId' ]
    },
    {
      fields: [ 'replaySettingId' ],
      unique: true
    }
  ]
})
export class VideoLiveSessionModel extends SequelizeModel<VideoLiveSessionModel> {
  @CreatedAt
  declare createdAt: Date

  @UpdatedAt
  declare updatedAt: Date

  @AllowNull(false)
  @Column(DataType.DATE)
  declare startDate: Date

  @AllowNull(true)
  @Column(DataType.DATE)
  declare endDate: Date

  @AllowNull(true)
  @Column
  declare error: LiveVideoErrorType

  @AllowNull(false)
  @Column
  declare saveReplay: boolean

  @AllowNull(false)
  @Column
  declare endingProcessed: boolean

  // Name of the directory that contains the recording of this session, until it is combined with the ones of the other sessions
  @AllowNull(true)
  @Column
  declare pendingReplayDirectory: string

  // Set when a job that combines the recording has been created
  @AllowNull(true)
  @Column(DataType.DATE)
  declare combineRequestedAt: Date

  @ForeignKey(() => VideoModel)
  @Column
  declare replayVideoId: number

  @BelongsTo(() => VideoModel, {
    foreignKey: {
      allowNull: true,
      name: 'replayVideoId'
    },
    as: 'ReplayVideo',
    onDelete: 'set null'
  })
  declare ReplayVideo: Awaited<VideoModel>

  @ForeignKey(() => VideoModel)
  @Column
  declare liveVideoId: number

  @BelongsTo(() => VideoModel, {
    foreignKey: {
      allowNull: true,
      name: 'liveVideoId'
    },
    as: 'LiveVideo',
    onDelete: 'set null'
  })
  declare LiveVideo: Awaited<VideoModel>

  @ForeignKey(() => VideoLiveReplaySettingModel)
  @Column
  declare replaySettingId: number

  @BelongsTo(() => VideoLiveReplaySettingModel, {
    foreignKey: {
      allowNull: true
    },
    onDelete: 'set null'
  })
  declare ReplaySetting: Awaited<VideoLiveReplaySettingModel>

  @BeforeDestroy
  static deleteReplaySetting (instance: VideoLiveSessionModel) {
    return VideoLiveReplaySettingModel.destroy({
      where: {
        id: instance.replaySettingId
      }
    })
  }

  static load (id: number): Promise<MVideoLiveSession> {
    return VideoLiveSessionModel.findOne({
      where: { id }
    })
  }

  static findSessionOfReplay (replayVideoId: number) {
    const query = {
      where: {
        replayVideoId
      },
      // The replay can combine multiple sessions
      order: [ [ 'startDate', 'ASC' ] ] as [string, string][]
    }

    return VideoLiveSessionModel.scope(ScopeNames.WITH_REPLAY).findOne(query)
  }

  static findCurrentSessionOf (videoUUID: string) {
    return VideoLiveSessionModel.findOne({
      where: {
        endDate: null
      },
      include: [
        {
          model: VideoModel.unscoped(),
          as: 'LiveVideo',
          required: true,
          where: {
            uuid: videoUUID
          }
        }
      ],
      order: [ [ 'startDate', 'DESC' ] ]
    })
  }

  static findLatestSessionOf (videoId: number) {
    return VideoLiveSessionModel.findOne({
      where: {
        liveVideoId: videoId
      },
      order: [ [ 'startDate', 'DESC' ] ]
    })
  }

  // ---------------------------------------------------------------------------
  // Combined replays
  // ---------------------------------------------------------------------------

  static countPendingReplays (liveVideoId: number) {
    return VideoLiveSessionModel.count({ where: this.buildPendingReplayWhere(liveVideoId) })
  }

  static hasPendingReplayDirectory (liveVideoId: number, pendingReplayDirectory: string) {
    return VideoLiveSessionModel.count({ where: { liveVideoId, pendingReplayDirectory } })
      .then(count => count !== 0)
  }

  static listPendingReplaysByIds (liveVideoId: number, ids: number[]): Promise<MVideoLiveSession[]> {
    return VideoLiveSessionModel.findAll({
      where: {
        ...this.buildPendingReplayWhere(liveVideoId),

        id: ids
      },
      order: [ [ 'startDate', 'ASC' ] ]
    })
  }

  // Atomic, so concurrent requests can't combine the same recordings twice
  static async claimPendingReplays (liveVideoId: number) {
    const [ , sessions ] = await VideoLiveSessionModel.update({ combineRequestedAt: new Date() }, {
      where: {
        ...this.buildPendingReplayWhere(liveVideoId),
        ...this.buildUnclaimedWhere()
      },
      returning: true
    })

    return sessions.map(s => s.id)
  }

  // Also bumps `updatedAt`, so the scheduler waits before trying again
  static releasePendingReplays (ids: number[]) {
    return VideoLiveSessionModel.update({ combineRequestedAt: null }, {
      where: {
        id: ids,
        pendingReplayDirectory: { [Op.ne]: null }
      }
    })
  }

  // Lives that are not streaming (they may be finished if a previous attempt failed), and whose recordings have been waiting for too long
  static async listLiveIdsWithOutdatedPendingReplays (delayMs: number) {
    const sessions = await VideoLiveSessionModel.findAll({
      attributes: [ 'id', 'liveVideoId', 'updatedAt' ],
      where: {
        pendingReplayDirectory: { [Op.ne]: null },
        ...this.buildUnclaimedWhere()
      },
      include: [
        {
          attributes: [ 'id' ],
          model: VideoModel.unscoped(),
          as: 'LiveVideo',
          required: true,
          where: { state: [ VideoState.WAITING_FOR_LIVE, VideoState.LIVE_ENDED ] }
        }
      ]
    })

    const lastUpdates = new Map<number, number>()
    for (const session of sessions) {
      lastUpdates.set(session.liveVideoId, Math.max(session.updatedAt.getTime(), lastUpdates.get(session.liveVideoId) ?? 0))
    }

    return Array.from(lastUpdates.entries())
      .filter(([ _, lastUpdate ]) => lastUpdate < Date.now() - delayMs)
      .map(([ liveVideoId ]) => liveVideoId)
  }

  private static buildPendingReplayWhere (liveVideoId: number) {
    return { liveVideoId, pendingReplayDirectory: { [Op.ne]: null } }
  }

  private static buildUnclaimedWhere (): WhereOptions<AttributesOnly<VideoLiveSessionModel>> {
    return {
      combineRequestedAt: {
        [Op.or]: [
          { [Op.is]: null },
          { [Op.lt]: new Date(Date.now() - VIDEO_LIVE.COMBINE_REPLAYS_LOST_JOB_DELAY) }
        ]
      }
    }
  }

  // ---------------------------------------------------------------------------

  static listSessionsOfLiveForAPI (options: {
    videoId: number
    count: number
    sort: string
  }) {
    const { videoId, count, sort } = options

    const query: FindOptions<AttributesOnly<VideoLiveSessionModel>> = {
      where: {
        liveVideoId: videoId
      },
      limit: count,
      order: getSort(sort)
    }

    return VideoLiveSessionModel.scope(ScopeNames.WITH_REPLAY).findAll(query)
  }

  getCombineState (): LiveVideoSessionCombineState | null {
    if (!this.pendingReplayDirectory) return null

    return this.combineRequestedAt
      ? 'processing'
      : 'waiting'
  }

  toFormattedJSON (this: MVideoLiveSessionReplay): LiveVideoSession {
    const replayVideo = this.ReplayVideo
      ? {
        id: this.ReplayVideo.id,
        uuid: this.ReplayVideo.uuid,
        shortUUID: uuidToShort(this.ReplayVideo.uuid)
      }
      : undefined

    const replaySettings = this.replaySettingId
      ? this.ReplaySetting.toFormattedJSON()
      : undefined

    return {
      id: this.id,
      startDate: this.startDate.toISOString(),
      endDate: this.endDate
        ? this.endDate.toISOString()
        : null,
      endingProcessed: this.endingProcessed,
      saveReplay: this.saveReplay,
      replaySettings,
      combineState: this.getCombineState(),
      replayVideo,
      error: this.error
    }
  }
}
