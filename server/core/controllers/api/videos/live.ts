import { pick } from '@peertube/peertube-core-utils'
import {
  HttpStatusCode,
  LiveVideoCreate,
  LiveVideoUpdate,
  UserRight,
  VideoChannelActivityAction,
  VideoState
} from '@peertube/peertube-models'
import { uuidToShort } from '@peertube/peertube-node-utils'
import { exists, isArray } from '@server/helpers/custom-validators/misc.js'
import { retryTransactionWrapper, runTransaction } from '@server/helpers/database-utils.js'
import { createReqFiles } from '@server/helpers/express-utils.js'
import { getFormattedObjects } from '@server/helpers/utils.js'
import { getVideoThumbnailFile } from '@server/helpers/video.js'
import { ASSETS_PATH, MIMETYPES } from '@server/initializers/constants.js'
import { scheduleVideoFederation } from '@server/lib/activitypub/videos/index.js'
import { auditLog, buildVideoAuditEntity, buildVideoLiveAuditEntity, getAuditActorFromRes } from '@server/lib/audit-log/index.js'
import { finishPermanentLive } from '@server/lib/live/live-combined-replay.js'
import { LiveManager } from '@server/lib/live/live-manager.js'
import { LocalVideoCreator } from '@server/lib/local-video-creator.js'
import { Hooks } from '@server/lib/plugins/hooks.js'
import { checkCanManageVideo } from '@server/middlewares/validators/shared/videos.js'
import {
  videoLiveAddValidator,
  videoLiveFindReplaySessionValidator,
  videoLiveFinishValidator,
  videoLiveGetValidatorFactory,
  videoLiveListSessionsValidator,
  videoLiveOwnerValidator,
  videoLivePreviewFileValidator,
  videoLiveReturnToPreviewValidator,
  videoLiveUpdateValidator
} from '@server/middlewares/validators/videos/video-live.js'
import { VideoChannelActivityModel } from '@server/models/video/video-channel-activity.js'
import { VideoLiveReplaySettingModel } from '@server/models/video/video-live-replay-setting.js'
import { VideoLiveScheduleModel } from '@server/models/video/video-live-schedule.js'
import { VideoLiveSessionModel } from '@server/models/video/video-live-session.js'
import { MVideo, MVideoLive, MVideoLiveWithSettingSchedules } from '@server/types/models/index.js'
import express from 'express'
import { Transaction } from 'sequelize'
import { createLogger } from '../../../helpers/logger.js'
import {
  asyncMiddleware,
  asyncRetryTransactionMiddleware,
  authenticate,
  liveSessionsSortValidator,
  optionalAuthenticate,
  primaryOnly,
  setLiveSessionsSort
} from '../../../middlewares/index.js'

const logger = createLogger('api', 'live')

const liveRouter = express.Router()

const reqVideoFileLive = createReqFiles([ 'thumbnailfile', 'previewfile' ], MIMETYPES.IMAGE.MIMETYPE_EXT)

liveRouter.post(
  '/live',
  authenticate,
  reqVideoFileLive,
  asyncMiddleware(videoLiveAddValidator),
  asyncRetryTransactionMiddleware(addLiveVideo)
)

liveRouter.get(
  '/live/:videoId/sessions',
  authenticate,
  liveSessionsSortValidator,
  setLiveSessionsSort,
  asyncMiddleware(videoLiveGetValidatorFactory('with-rights')),
  asyncMiddleware(videoLiveListSessionsValidator),
  asyncMiddleware(listLiveVideoSessions)
)

liveRouter.get(
  '/live/:videoId',
  optionalAuthenticate,
  asyncMiddleware(videoLiveGetValidatorFactory('with-rights')),
  asyncMiddleware(getLiveVideo)
)

liveRouter.put(
  '/live/:videoId',
  authenticate,
  asyncMiddleware(videoLiveGetValidatorFactory('full')),
  asyncMiddleware(videoLiveUpdateValidator),
  asyncRetryTransactionMiddleware(updateLiveVideo)
)

liveRouter.post(
  '/live/:videoId/finish',
  authenticate,
  asyncMiddleware(videoLiveGetValidatorFactory('full')),
  asyncMiddleware(videoLiveFinishValidator),
  asyncMiddleware(finishLiveVideo)
)

// Previews only exist in the primary process, the one running the RTMP server

liveRouter.get(
  '/live/:videoId/preview',
  primaryOnly,
  authenticate,
  asyncMiddleware(videoLiveGetValidatorFactory('with-rights')),
  videoLiveOwnerValidator,
  asyncMiddleware(getLivePreview)
)

liveRouter.get(
  '/live/:videoUUID/preview/files/:filename',
  primaryOnly,
  authenticate,
  videoLivePreviewFileValidator,
  getLivePreviewFile
)

liveRouter.post(
  '/live/:videoId/go-live',
  primaryOnly,
  authenticate,
  asyncMiddleware(videoLiveGetValidatorFactory('with-rights')),
  videoLiveOwnerValidator,
  asyncMiddleware(goLiveFromPreview)
)

liveRouter.post(
  '/live/:videoId/back-to-preview',
  primaryOnly,
  authenticate,
  asyncMiddleware(videoLiveGetValidatorFactory('with-rights')),
  videoLiveOwnerValidator,
  videoLiveReturnToPreviewValidator,
  asyncMiddleware(returnToLivePreview)
)

liveRouter.get(
  '/:videoId/live-session',
  asyncMiddleware(videoLiveFindReplaySessionValidator),
  getLiveReplaySession
)

// ---------------------------------------------------------------------------

export {
  liveRouter
}

// ---------------------------------------------------------------------------

async function getLiveVideo (req: express.Request, res: express.Response) {
  const videoLive = res.locals.videoLive
  const video = res.locals.videoWithRights

  const canSeePrivateInformation = await checkCanManageVideo({
    user: res.locals.oauth?.token.User,
    video,
    right: UserRight.GET_ANY_LIVE,
    req,
    res: null,
    checkIsLocal: true,
    checkIsOwner: false
  })

  return res.json(videoLive.toFormattedJSON({ isLocal: video.isLocal(), canSeePrivateInformation }))
}

function getLiveReplaySession (req: express.Request, res: express.Response) {
  const session = res.locals.videoLiveSession

  return res.json(session.toFormattedJSON())
}

async function listLiveVideoSessions (req: express.Request, res: express.Response) {
  const videoLive = res.locals.videoLive

  const data = await VideoLiveSessionModel.listSessionsOfLiveForAPI({
    videoId: videoLive.videoId,
    count: 100,
    sort: req.query.sort
  })

  return res.json(getFormattedObjects(data, data.length))
}

async function finishLiveVideo (req: express.Request, res: express.Response) {
  const video = res.locals.videoFull

  const finished = await logger.withContext([ video.uuid ], () => finishPermanentLive(video))

  // The stream started after the validation of the request
  if (!finished) {
    return res.fail({
      status: HttpStatusCode.CONFLICT_409,
      message: req.t('Cannot finish a live that is still streaming')
    })
  }

  return res.status(HttpStatusCode.NO_CONTENT_204).end()
}

async function getLivePreview (req: express.Request, res: express.Response) {
  return res.json(await LiveManager.Instance.getPreviewInformation(res.locals.videoWithRights, res.locals.videoLive))
}

function getLivePreviewFile (req: express.Request, res: express.Response, next: express.NextFunction) {
  const { videoUUID, filename } = req.params

  const directory = LiveManager.Instance.getPreviewDirectory(videoUUID, res.locals.oauth.token.User.id)
  if (!directory) return res.sendStatus(HttpStatusCode.NOT_FOUND_404)

  res.setHeader('Cache-Control', 'private, no-store')

  return res.sendFile(filename, { root: directory, cacheControl: false }, err => {
    if (!err) return
    if (res.headersSent) return res.destroy()

    // The segment has just been removed, or the preview has just been stopped
    if ((err as any).status === HttpStatusCode.NOT_FOUND_404) return res.sendStatus(HttpStatusCode.NOT_FOUND_404)

    return next(err)
  })
}

async function goLiveFromPreview (req: express.Request, res: express.Response) {
  const video = res.locals.videoWithRights

  const started = await logger.withContext([ video.uuid ], () => LiveManager.Instance.goLiveFromPreview(video.uuid))

  if (!started) {
    return res.fail({
      status: HttpStatusCode.CONFLICT_409,
      message: req.t('Cannot go live because there is no stream in preview')
    })
  }

  return res.status(HttpStatusCode.NO_CONTENT_204).end()
}

async function returnToLivePreview (req: express.Request, res: express.Response) {
  const video = res.locals.videoWithRights

  await logger.withContext([ video.uuid ], () => LiveManager.Instance.returnToPreview(res.locals.videoLive, video.uuid))

  return res.status(HttpStatusCode.NO_CONTENT_204).end()
}

async function updateLiveVideo (req: express.Request, res: express.Response) {
  const body: LiveVideoUpdate = req.body

  const video = res.locals.videoFull
  const videoLive = res.locals.videoLive

  return logger.withContext([ video.uuid ], async () => {
    const oldLiveAuditEntity = auditLog.snapshot(() => buildLiveAuditEntity(video, videoLive, videoLive.ReplaySetting?.privacy))

    // A retried transaction must start from the DB state, not from the values set by the rolled back attempt
    const {
      replaySettingId: oldReplaySettingId,
      saveReplay: oldSaveReplay,
      permanentLive: oldPermanentLive,
      previewBeforeLive: oldPreviewBeforeLive
    } = videoLive

    await retryTransactionWrapper(() => {
      return runTransaction(async t => {
        videoLive.replaySettingId = oldReplaySettingId
        videoLive.saveReplay = oldSaveReplay

        const newReplaySettingModel = await updateReplaySettings(videoLive, body, t)

        if (newReplaySettingModel) videoLive.replaySettingId = newReplaySettingModel.id
        else videoLive.replaySettingId = null

        if (exists(body.permanentLive)) videoLive.permanentLive = body.permanentLive
        if (exists(body.combineReplays)) videoLive.combineReplays = body.combineReplays
        if (exists(body.previewBeforeLive)) videoLive.previewBeforeLive = body.previewBeforeLive

        // Not the same kind of live anymore: the next stream has to be previewed
        if (videoLive.previewBeforeLive !== oldPreviewBeforeLive || videoLive.permanentLive !== oldPermanentLive) {
          videoLive.onAir = false
        }

        if (exists(body.latencyMode)) videoLive.latencyMode = body.latencyMode
        if (exists(body.dvrWindow)) videoLive.dvrWindow = body.dvrWindow

        if (body.schedules !== undefined) {
          await VideoLiveScheduleModel.deleteAllOfLiveId(videoLive.id, t)
          videoLive.LiveSchedules = []

          if (isArray(body.schedules)) {
            videoLive.LiveSchedules = await VideoLiveScheduleModel.addToLiveId(videoLive.id, body.schedules.map(s => s.startAt), t)
          }
        }

        video.VideoLive = await videoLive.save({ transaction: t })

        auditLog.update(
          getAuditActorFromRes(res),
          () => buildLiveAuditEntity(video, videoLive, newReplaySettingModel?.privacy),
          oldLiveAuditEntity,
          { transaction: t }
        )

        await VideoChannelActivityModel.addVideoActivity({
          action: VideoChannelActivityAction.UPDATE,
          user: res.locals.oauth.token.User,
          channel: video.VideoChannel,
          video,
          transaction: t
        })
      })
    })

    scheduleVideoFederation({ video })

    return res.status(HttpStatusCode.NO_CONTENT_204).end()
  })
}

async function updateReplaySettings (videoLive: MVideoLive, body: LiveVideoUpdate, t: Transaction) {
  if (exists(body.saveReplay)) videoLive.saveReplay = body.saveReplay

  // The live replay is not saved anymore, destroy the old model if it existed
  if (!videoLive.saveReplay) {
    if (videoLive.replaySettingId) {
      await VideoLiveReplaySettingModel.removeSettings(videoLive.replaySettingId, t)
    }

    return undefined
  }

  const settingModel = videoLive.replaySettingId
    ? await VideoLiveReplaySettingModel.load(videoLive.replaySettingId, t)
    : new VideoLiveReplaySettingModel()

  if (exists(body.replaySettings?.privacy)) settingModel.privacy = body.replaySettings.privacy

  return settingModel.save({ transaction: t })
}

async function addLiveVideo (req: express.Request, res: express.Response) {
  const videoInfo: LiveVideoCreate = req.body

  await logger.inContext(async () => {
    const thumbnailfile = getVideoThumbnailFile(req.files)

    const localVideoCreator = new LocalVideoCreator({
      channel: res.locals.videoChannel,
      chapters: undefined,
      fallbackChapters: {
        fromDescription: false,
        finalFallback: undefined
      },
      liveAttributes: pick(videoInfo, [
        'saveReplay',
        'permanentLive',
        'combineReplays',
        'previewBeforeLive',
        'latencyMode',
        'dvrWindow',
        'replaySettings',
        'schedules'
      ]),
      videoAttributeResultHook: 'filter:api.video.live.video-attribute.result',
      videoAttributes: {
        ...videoInfo,

        duration: 0,
        state: VideoState.WAITING_FOR_LIVE,
        isLive: true,
        inputFilename: null
      },
      fileInput: undefined,
      user: res.locals.oauth.token.User,

      thumbnail: thumbnailfile
        ? {
          path: thumbnailfile.path,
          automaticallyGenerated: false,
          keepOriginal: false
        }
        : {
          path: ASSETS_PATH.DEFAULT_LIVE_BACKGROUND,
          automaticallyGenerated: true,
          keepOriginal: true
        }
    })

    const { video } = await localVideoCreator.create()

    auditLog.create(getAuditActorFromRes(res), () => buildVideoAuditEntity(video.toFormattedDetailsJSON()))

    logger.info('Video live %s with uuid %s created.', videoInfo.name, video.uuid)

    Hooks.runAction('action:api.live-video.created', { video, req, res })

    return res.json({
      video: {
        id: video.id,
        shortUUID: uuidToShort(video.uuid),
        uuid: video.uuid
      }
    })
  })
}

function buildLiveAuditEntity (video: MVideo, videoLive: MVideoLiveWithSettingSchedules, replayPrivacy: number) {
  return buildVideoLiveAuditEntity({
    video,
    saveReplay: videoLive.saveReplay,
    replayPrivacy: replayPrivacy ?? null,
    permanentLive: videoLive.permanentLive,
    combineReplays: videoLive.combineReplays,
    previewBeforeLive: videoLive.previewBeforeLive,
    latencyMode: videoLive.latencyMode,
    dvrWindow: videoLive.dvrWindow,
    schedules: videoLive.LiveSchedules
  })
}
