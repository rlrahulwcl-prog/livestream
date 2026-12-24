import {
  HttpStatusCode,
  LiveVideoCreate,
  LiveVideoLatencyMode,
  LiveVideoUpdate,
  ServerErrorCode,
  UserRight,
  VideoState
} from '@peertube/peertube-models'
import { areLiveSchedulesValid, isLiveDvrWindowValid, isLiveLatencyModeValid } from '@server/helpers/custom-validators/video-lives.js'
import { getVideoWithAttributes } from '@server/helpers/video.js'
import { CONSTRAINTS_FIELDS } from '@server/initializers/constants.js'
import { getReachedLiveLimit } from '@server/lib/live/live-limits.js'
import { PreviewSession } from '@server/lib/live/shared/index.js'
import { VideoLoadType } from '@server/lib/model-loaders/video.js'
import { isLocalLiveVideoAccepted } from '@server/lib/moderation.js'
import { Hooks } from '@server/lib/plugins/hooks.js'
import { VideoLiveSessionModel } from '@server/models/video/video-live-session.js'
import { VideoLiveModel } from '@server/models/video/video-live.js'
import { MUserId, MVideoAccountLight } from '@server/types/models/index.js'
import express from 'express'
import { body, param } from 'express-validator'
import { exists, isBooleanValid, isIdValid, isUUIDValid, toBooleanOrNull, toIntOrNull } from '../../../helpers/custom-validators/misc.js'
import { isValidPasswordProtectedPrivacy, isVideoNameValid, isVideoReplayPrivacyValid } from '../../../helpers/custom-validators/videos.js'
import { cleanUpReqFiles } from '../../../helpers/express-utils.js'
import { createLogger } from '../../../helpers/logger.js'
import { CONFIG } from '../../../initializers/config.js'
import {
  areValidationErrors,
  checkCanManageVideo,
  checkCanSeeVideo,
  doesChannelIdExist,
  doesVideoExist,
  isValidVideoIdParam
} from '../shared/index.js'
import { areErrorsInNSFW, getCommonVideoEditAttributes } from './videos.js'

const logger = createLogger()

export const videoLiveGetValidatorFactory = (loadType: Extract<VideoLoadType, 'with-rights' | 'full'>) => {
  return [
    isValidVideoIdParam('videoId'),

    async (req: express.Request, res: express.Response, next: express.NextFunction) => {
      if (areValidationErrors(req, res)) return
      if (!await doesVideoExist(req.params.videoId, res, loadType)) return

      const video = res.locals.videoFull || res.locals.videoWithRights
      if (!await checkCanSeeVideo({ req, res, video, paramId: req.params.videoId })) return

      const videoLive = await VideoLiveModel.loadByVideoIdFull(getVideoWithAttributes(res).id)
      if (!videoLive) return res.sendStatus(HttpStatusCode.NOT_FOUND_404)

      res.locals.videoLive = videoLive

      return next()
    }
  ]
}

export const videoLiveAddValidator = getCommonVideoEditAttributes().concat([
  body('channelId')
    .customSanitizer(toIntOrNull)
    .custom(isIdValid),

  body('name')
    .custom(isVideoNameValid).withMessage(
      `Should have a video name between ${CONSTRAINTS_FIELDS.VIDEOS.NAME.min} and ${CONSTRAINTS_FIELDS.VIDEOS.NAME.max} characters long`
    ),

  body('saveReplay')
    .optional()
    .customSanitizer(toBooleanOrNull)
    .custom(isBooleanValid).withMessage('Should have a valid saveReplay boolean'),

  body('combineReplays')
    .optional()
    .customSanitizer(toBooleanOrNull)
    .custom(isBooleanValid).withMessage('Should have a valid combineReplays boolean'),

  body('previewBeforeLive')
    .optional()
    .customSanitizer(toBooleanOrNull)
    .custom(isBooleanValid).withMessage('Should have a valid previewBeforeLive boolean'),

  body('replaySettings.privacy')
    .optional()
    .customSanitizer(toIntOrNull)
    .custom(isVideoReplayPrivacyValid),

  body('permanentLive')
    .optional()
    .customSanitizer(toBooleanOrNull)
    .custom(isBooleanValid).withMessage('Should have a valid permanentLive boolean'),

  body('latencyMode')
    .optional()
    .customSanitizer(toIntOrNull)
    .custom(isLiveLatencyModeValid),

  body('dvrWindow')
    .optional()
    .customSanitizer(toIntOrNull)
    .custom(v => isLiveDvrWindowValid(v, CONFIG.LIVE.DVR.MAX_WINDOW))
    .withMessage('Should have a valid dvrWindow integer'),

  body('videoPasswords')
    .optional()
    .isArray()
    .withMessage('Video passwords should be an array.'),

  body('schedules')
    .optional()
    .custom(areLiveSchedulesValid).withMessage('Should have a valid schedules array'),

  async (req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (areValidationErrors(req, res)) return cleanUpReqFiles(req)
    if (areErrorsInNSFW(req, res)) return cleanUpReqFiles(req)

    if (!isValidPasswordProtectedPrivacy(req, res)) return cleanUpReqFiles(req)

    if (CONFIG.LIVE.ENABLED !== true) {
      cleanUpReqFiles(req)

      return res.fail({
        status: HttpStatusCode.FORBIDDEN_403,
        message: req.t('Live is not enabled on this instance'),
        type: ServerErrorCode.LIVE_NOT_ENABLED
      })
    }

    const body: LiveVideoCreate = req.body

    if (hasValidSaveReplay(body) !== true) {
      cleanUpReqFiles(req)

      return res.fail({
        status: HttpStatusCode.FORBIDDEN_403,
        message: req.t('Saving live replay is not enabled on this instance'),
        type: ServerErrorCode.LIVE_NOT_ALLOWING_REPLAY
      })
    }

    if (hasValidLatencyMode(body) !== true) {
      cleanUpReqFiles(req)

      return res.fail({
        status: HttpStatusCode.FORBIDDEN_403,
        message: req.t('Custom latency mode is not allowed by this instance')
      })
    }

    if (checkLiveDVRConsistency({ req, res, body }) !== true) {
      cleanUpReqFiles(req)
      return
    }

    if (!await doesChannelIdExist({ id: body.channelId, req, res, checkCanManage: true, checkIsLocal: true, checkIsOwner: false })) {
      return cleanUpReqFiles(req)
    }

    const reachedLiveLimit = await getReachedLiveLimit({
      userAccountId: res.locals.oauth.token.User.Account.id,
      channelAccountId: res.locals.videoChannel.accountId
    })

    if (reachedLiveLimit === 'instance') {
      cleanUpReqFiles(req)

      return res.fail({
        status: HttpStatusCode.FORBIDDEN_403,
        message: req.t('Cannot create this live because the max instance lives limit is reached.'),
        type: ServerErrorCode.MAX_INSTANCE_LIVES_LIMIT_REACHED
      })
    }

    if (reachedLiveLimit === 'user') {
      cleanUpReqFiles(req)

      return res.fail({
        status: HttpStatusCode.FORBIDDEN_403,
        message: req.t('Cannot create this live because the max user lives limit is reached.'),
        type: ServerErrorCode.MAX_USER_LIVES_LIMIT_REACHED
      })
    }

    if (!await isLiveVideoAccepted(req, res)) return cleanUpReqFiles(req)

    return next()
  }
])

export const videoLiveUpdateValidator = [
  body('saveReplay')
    .optional()
    .customSanitizer(toBooleanOrNull)
    .custom(isBooleanValid).withMessage('Should have a valid saveReplay boolean'),

  body('combineReplays')
    .optional()
    .customSanitizer(toBooleanOrNull)
    .custom(isBooleanValid).withMessage('Should have a valid combineReplays boolean'),

  body('previewBeforeLive')
    .optional()
    .customSanitizer(toBooleanOrNull)
    .custom(isBooleanValid).withMessage('Should have a valid previewBeforeLive boolean'),

  body('replaySettings.privacy')
    .optional()
    .customSanitizer(toIntOrNull)
    .custom(isVideoReplayPrivacyValid),

  body('latencyMode')
    .optional()
    .customSanitizer(toIntOrNull)
    .custom(isLiveLatencyModeValid),

  body('dvrWindow')
    .optional()
    .customSanitizer(toIntOrNull)
    .custom(v => isLiveDvrWindowValid(v, CONFIG.LIVE.DVR.MAX_WINDOW))
    .withMessage('Should have a valid dvrWindow integer'),

  body('schedules')
    .optional()
    .custom(areLiveSchedulesValid).withMessage('Should have a valid schedules array'),

  async (req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (areValidationErrors(req, res)) return

    const body: LiveVideoUpdate = req.body

    if (hasValidSaveReplay(body) !== true) {
      return res.fail({
        status: HttpStatusCode.FORBIDDEN_403,
        message: req.t('Saving live replay is not allowed by this instance')
      })
    }

    if (hasValidLatencyMode(body) !== true) {
      return res.fail({
        status: HttpStatusCode.FORBIDDEN_403,
        message: req.t('Custom latency mode is not allowed by this instance')
      })
    }

    if (!checkLiveSettingsReplayConsistency({ req, res, body })) return
    if (!checkLiveDVRConsistency({ req, res, body })) return

    if (res.locals.videoFull.state !== VideoState.WAITING_FOR_LIVE) {
      return res.fail({ message: req.t('Cannot update a live that has already started') })
    }

    // Check the user can manage the live
    const user = res.locals.oauth.token.User
    if (
      !await checkCanManageVideo({
        user,
        video: res.locals.videoFull,
        right: UserRight.UPDATE_ANY_VIDEO,
        req,
        res,
        checkIsLocal: true,
        checkIsOwner: false
      })
    ) return

    if (!await checkPendingReplaysConsistency({ req, res, body })) return

    // Only the owner decides when the stream is visible by viewers
    if (
      exists(body.previewBeforeLive) &&
      body.previewBeforeLive !== res.locals.videoLive.previewBeforeLive &&
      !isLiveOwner(res.locals.videoFull, user)
    ) {
      return res.fail({
        status: HttpStatusCode.FORBIDDEN_403,
        message: req.t('Only the owner of the live can change its preview setting')
      })
    }

    return next()
  }
]

// Contrary to other endpoints, channel editors and moderators are refused
export const videoLiveOwnerValidator = (req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (!isLiveOwner(res.locals.videoWithRights, res.locals.oauth.token.User)) {
    return res.fail({
      status: HttpStatusCode.FORBIDDEN_403,
      message: req.t('Only the owner of the live can manage its preview')
    })
  }

  return next()
}

export const videoLivePreviewFileValidator = [
  param('videoUUID')
    .custom(isUUIDValid),

  param('filename')
    .custom(v => PreviewSession.isPreviewFilename(v)),

  (req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (areValidationErrors(req, res)) return

    return next()
  }
]

export const videoLiveReturnToPreviewValidator = (req: express.Request, res: express.Response, next: express.NextFunction) => {
  const videoLive = res.locals.videoLive

  if (!videoLive.previewBeforeLive) {
    return res.fail({ message: req.t('The preview is not enabled in this live') })
  }

  // Interrupting a normal live ends it
  if (!videoLive.permanentLive) {
    return res.fail({ message: req.t('Only permanent lives can go back to preview') })
  }

  if (res.locals.videoWithRights.state === VideoState.LIVE_ENDED) {
    return res.fail({ message: req.t('This live is already finished') })
  }

  return next()
}

export const videoLiveFinishValidator = [
  async (req: express.Request, res: express.Response, next: express.NextFunction) => {
    const video = res.locals.videoFull

    if (
      !await checkCanManageVideo({
        user: res.locals.oauth.token.User,
        video,
        right: UserRight.UPDATE_ANY_VIDEO,
        req,
        res,
        checkIsLocal: true,
        checkIsOwner: false
      })
    ) return

    if (!res.locals.videoLive.hasCombinedReplay()) {
      return res.fail({ message: req.t('Only permanent lives that combine their replays can be finished') })
    }

    if (video.state === VideoState.LIVE_ENDED) {
      // Allow to try again if the recordings could not be combined
      if (await VideoLiveSessionModel.countPendingReplays(video.id) === 0) {
        return res.fail({ message: req.t('This live is already finished') })
      }

      return next()
    }

    if (video.state !== VideoState.WAITING_FOR_LIVE) {
      return res.fail({
        status: HttpStatusCode.CONFLICT_409,
        message: req.t('Cannot finish a live that is still streaming')
      })
    }

    return next()
  }
]

export const videoLiveListSessionsValidator = [
  async (req: express.Request, res: express.Response, next: express.NextFunction) => {
    // Check the user can manage the live
    const user = res.locals.oauth.token.User
    if (
      !await checkCanManageVideo({
        user,
        video: res.locals.videoWithRights,
        right: UserRight.GET_ANY_LIVE,
        req,
        res,
        checkIsLocal: true,
        checkIsOwner: false
      })
    ) return

    return next()
  }
]

export const videoLiveFindReplaySessionValidator = [
  isValidVideoIdParam('videoId'),

  async (req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (areValidationErrors(req, res)) return
    if (!await doesVideoExist(req.params.videoId, res, 'with-rights')) return

    const video = res.locals.videoWithRights
    if (!await checkCanSeeVideo({ req, res, video, paramId: req.params.videoId })) return

    const session = await VideoLiveSessionModel.findSessionOfReplay(video.id)
    if (!session) return res.fail({ status: HttpStatusCode.NOT_FOUND_404, message: req.t('No live replay found') })

    res.locals.videoLiveSession = session

    return next()
  }
]

// ---------------------------------------------------------------------------
// Private
// ---------------------------------------------------------------------------

function isLiveOwner (video: MVideoAccountLight, user: MUserId) {
  return video.isLocal() && video.VideoChannel.Account.userId === user.id
}

async function isLiveVideoAccepted (req: express.Request, res: express.Response) {
  // Check we accept this video
  const acceptParameters = {
    liveVideoBody: req.body,
    user: res.locals.oauth.token.User
  }
  const acceptedResult = await Hooks.wrapFun(
    isLocalLiveVideoAccepted,
    acceptParameters,
    'filter:api.live-video.create.accept.result'
  )

  if (acceptedResult?.accepted !== true) {
    logger.info('Refused local live video.', { acceptedResult, acceptParameters })

    res.fail({
      status: HttpStatusCode.FORBIDDEN_403,
      message: acceptedResult.errorMessage || 'Refused local live video'
    })
    return false
  }

  return true
}

function hasValidSaveReplay (body: LiveVideoUpdate | LiveVideoCreate) {
  if (CONFIG.LIVE.ALLOW_REPLAY !== true && body.saveReplay === true) return false

  return true
}

function hasValidLatencyMode (body: LiveVideoUpdate | LiveVideoCreate) {
  if (
    CONFIG.LIVE.LATENCY_SETTING.ENABLED !== true &&
    exists(body.latencyMode) &&
    body.latencyMode !== LiveVideoLatencyMode.DEFAULT
  ) return false

  return true
}

function checkLiveSettingsReplayConsistency (options: {
  req: express.Request
  res: express.Response
  body: LiveVideoUpdate
}) {
  const { req, res, body } = options

  // We now save replays of this live, so replay settings are mandatory
  if (res.locals.videoLive.saveReplay !== true && body.saveReplay === true) {
    if (!exists(body.replaySettings)) {
      res.fail({
        status: HttpStatusCode.BAD_REQUEST_400,
        message: req.t('Replay settings are missing now the live replay is saved')
      })
      return false
    }

    if (!exists(body.replaySettings.privacy)) {
      res.fail({
        status: HttpStatusCode.BAD_REQUEST_400,
        message: req.t('Privacy replay setting is missing now the live replay is saved')
      })
      return false
    }
  }

  // Save replay was and is not enabled, so send an error the user if it specified replay settings
  if ((!exists(body.saveReplay) && res.locals.videoLive.saveReplay === false) || body.saveReplay === false) {
    if (exists(body.replaySettings)) {
      res.fail({
        status: HttpStatusCode.BAD_REQUEST_400,
        message: req.t('Cannot save replay settings since live replay is not enabled')
      })
      return false
    }
  }

  return true
}

// Recordings that wait to be combined would never be published
async function checkPendingReplaysConsistency (options: {
  req: express.Request
  res: express.Response
  body: LiveVideoUpdate
}) {
  const { req, res, body } = options

  const stopsCombiningReplays = [ body.permanentLive, body.saveReplay, body.combineReplays ]
    .some(v => exists(v) && toBooleanOrNull(v) === false)

  if (!stopsCombiningReplays) return true
  if (await VideoLiveSessionModel.countPendingReplays(res.locals.videoLive.videoId) === 0) return true

  res.fail({
    status: HttpStatusCode.CONFLICT_409,
    message: req.t('This live has recordings waiting to be combined: finish the live before changing its replay settings')
  })
  return false
}

function checkLiveDVRConsistency (options: {
  req: express.Request
  res: express.Response
  body: LiveVideoUpdate
}) {
  const { req, res, body } = options

  if (exists(body.dvrWindow) && body.dvrWindow > 0 && !CONFIG.LIVE.DVR.MAX_WINDOW) {
    res.fail({
      status: HttpStatusCode.FORBIDDEN_403,
      message: req.t('DVR is not enabled on this instance')
    })

    return false
  }

  return true
}
