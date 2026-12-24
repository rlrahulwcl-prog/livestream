import { pick, redactRTMPStreamKeys, timeoutPromise, wait } from '@peertube/peertube-core-utils'
import {
  ffprobePromise,
  getVideoStreamBitrate,
  getVideoStreamDimensionsInfo,
  getVideoStreamFPS,
  hasAudioStream,
  hasVideoStream
} from '@peertube/peertube-ffmpeg'
import { LiveVideoError, LiveVideoErrorType, LiveVideoPreview, LiveVideoPreviewStatus, VideoResolution, VideoState } from '@peertube/peertube-models'
import { retryTransactionWrapper, runTransaction } from '@server/helpers/database-utils.js'
import { createLogger } from '@server/helpers/logger.js'
import { CONFIG, registerConfigChangedHandler } from '@server/initializers/config.js'
import { VIDEO_LIVE, WEBSERVER } from '@server/initializers/constants.js'
import { isSecondaryProcess } from '@server/initializers/process-role.js'
import { RunnerJobModel } from '@server/models/runner/runner-job.js'
import { UserModel } from '@server/models/user/user.js'
import { VideoLiveReplaySettingModel } from '@server/models/video/video-live-replay-setting.js'
import { VideoLiveSessionModel } from '@server/models/video/video-live-session.js'
import { VideoLiveModel } from '@server/models/video/video-live.js'
import { VideoStreamingPlaylistModel } from '@server/models/video/video-streaming-playlist.js'
import { VideoModel } from '@server/models/video/video.js'
import { MUser, MVideo, MVideoLive, MVideoLiveVideo, MVideoLiveVideoWithSetting } from '@server/types/models/index.js'
import { FfprobeData } from 'fluent-ffmpeg'
import { pathExists } from 'fs-extra/esm'
import { readFile, readdir } from 'fs/promises'
import { Server, createServer } from 'net'
import context from 'node-media-server/src/node_core_ctx.js'
import nodeMediaServerLogger from 'node-media-server/src/node_core_logger.js'
import NodeRtmpSession from 'node-media-server/src/node_rtmp_session.js'
import { Server as ServerTLS, createServer as createServerTLS } from 'tls'
import { scheduleVideoFederation } from '../activitypub/videos/index.js'
import { JobQueue } from '../job-queue/index.js'
import { Notifier } from '../notifier/notifier.js'
import { getLiveReplayBaseDirectory } from '../paths.js'
import { PeerTubeSocket } from '../peertube-socket.js'
import { Hooks } from '../plugins/hooks.js'
import type { LiveSessionStopPayload } from '../redis/index.js'
import { RedisChannels } from '../redis/index.js'
import { computeResolutionsToTranscode } from '../transcoding/transcoding-resolutions.js'
import { isUserQuotaValid } from '../user.js'
import { LiveQuotaStore } from './live-quota-store.js'
import { cleanupAndDestroyPermanentLive, getLiveSegmentTime, lockLiveFiles, removeLiveDirectoriesOfDeletedVideo } from './live-utils.js'
import { MuxingSession, PreviewSession } from './shared/index.js'

const logger = createLogger('live')

// Disable node media server logs
nodeMediaServerLogger.setLogType(0)

const config = {
  rtmp: {
    port: CONFIG.LIVE.RTMP.PORT,
    chunk_size: VIDEO_LIVE.RTMP.CHUNK_SIZE,
    gop_cache: VIDEO_LIVE.RTMP.GOP_CACHE,
    ping: CONFIG.LIVE.RTMP.PING,
    ping_timeout: CONFIG.LIVE.RTMP.PING_TIMEOUT
  }
}

type LiveInput = {
  fps: number
  bitrate: number
  ratio: number

  inputResolution: number
  allResolutions: number[]

  hasAudio: boolean
  hasVideo: boolean
  probe: FfprobeData
}

type LiveInputUrls = {
  inputLocalUrl: string
  inputPublicUrl: string
}

class LiveManager {
  private static instance: LiveManager

  private readonly muxingSessions = new Map<string, MuxingSession>()
  private readonly videoSessions = new Map<string, string>()

  // Video UUID -> cleanup of its current/last muxing session, or end of the setup of its current session
  // A permanent live can be streamed again before the previous session finished to write its files on disk
  private readonly sessionCleanups = new Map<string, { sessionId: string, cleanup: Promise<void> }>()

  // Video UUID -> stream only visible by the owner of the live, that didn't go live yet
  // The RTMP session also owns the video in videoSessions
  private readonly previews = new Map<string, { session: PreviewSession, input: LiveInput, urls: LiveInputUrls }>()

  // Video UUID -> RTMP session that will be previewed when its live is cleaned up
  private readonly returnsToPreview = new Map<string, { sessionId: string, input: LiveInput, urls: LiveInputUrls }>()

  private rtmpServer: Server
  private rtmpsServer: ServerTLS

  private running = false

  private constructor () {
  }

  init () {
    const events = this.getContext().nodeEvent
    events.on('postPublish', (sessionId: string, streamPath: string) => {
      logger.withContext([ sessionId ], () => {
        // Don't log streamPath: it contains the stream key, which is a long lived secret
        logger.debug('RTMP received stream', { id: sessionId })

        const splittedPath = streamPath.split('/')
        if (splittedPath.length !== 3 || splittedPath[1] !== VIDEO_LIVE.RTMP.BASE_PATH) {
          logger.warn('Live path is incorrect.')
          return this.abortSession(sessionId)
        }

        // Tag our readers with the publisher they are started for, so they can't read the stream of another publisher
        const session = this.getContext().sessions.get(sessionId)
        const inputLocalUrl = session.inputOriginLocalUrl + streamPath + '?publisher=' + sessionId
        const inputPublicUrl = session.inputOriginPublicUrl + streamPath + '?publisher=' + sessionId

        this.handleSession({ sessionId, inputPublicUrl, inputLocalUrl, streamKey: splittedPath[2] })
          .catch(err => logger.error('Cannot handle session', { err }))
      })
    })

    events.on('donePublish', (sessionId: string) => {
      logger.withContext([ sessionId ], () => {
        logger.info('Live session ended.', { sessionId })

        this.stopPreviewOfSession(sessionId)

        // The live is still being set up: release its video now, so the publisher can reconnect immediately
        // The setup will stop by itself
        if (!this.muxingSessions.has(sessionId)) {
          for (const [ videoUUID, videoSessionId ] of this.videoSessions) {
            if (videoSessionId === sessionId) this.videoSessions.delete(videoUUID)
          }
        }

        // Force session aborting, so we kill ffmpeg even if it still has data to process (slow CPU)
        setTimeout(() => this.abortSession(sessionId), VIDEO_LIVE.ABORT_DELAY_ON_RTMP_DISCONNECT)
      })
    })

    events.on('prePlay', (sessionId: string, streamPath: string, args: { publisher?: string }) => {
      const publisherId = this.getContext().publishers.get(streamPath)
      if (publisherId && args?.publisher === publisherId) return

      logger.withContext([ sessionId ], () => {
        logger.debug('RTMP player does not target the current publisher of the stream, rejecting it.')
      })

      this.getContext().sessions.get(sessionId)?.reject()
    })

    events.on('prePublish', (_sessionId: string, streamPath: string) => {
      const context = this.getContext()

      for (const playerId of context.idlePlayers) {
        const player = context.sessions.get(playerId)
        if (player?.playStreamPath !== streamPath) continue

        logger.withContext([ playerId ], () => {
          logger.debug('Dropping idle RTMP player of a previous publisher.')
        })

        context.idlePlayers.delete(playerId)
        player.stop()
      }
    })

    registerConfigChangedHandler(() => {
      if (!this.running && CONFIG.LIVE.ENABLED === true) {
        this.run().catch(err => logger.error('Cannot run live server.', { err }))
        return
      }

      if (this.running && CONFIG.LIVE.ENABLED === false) {
        this.stop()
      }
    })

    // Cleanup broken lives, that were terminated by a server restart for example
    this.handleBrokenLives()
      .catch(err => logger.error('Cannot handle broken lives.', { err }))
  }

  async run () {
    this.running = true

    if (CONFIG.LIVE.RTMP.ENABLED) {
      logger.info('Running RTMP server on port %d', CONFIG.LIVE.RTMP.PORT)

      this.rtmpServer = createServer(socket => {
        const session = new NodeRtmpSession(config, socket)

        session.inputOriginLocalUrl = 'rtmp://127.0.0.1:' + CONFIG.LIVE.RTMP.PORT
        session.inputOriginPublicUrl = WEBSERVER.RTMP_URL
        this.runRTMPSession(session)
      })

      this.rtmpServer.on('error', err => {
        logger.error('Cannot run RTMP server.', { err })
      })

      this.rtmpServer.listen(CONFIG.LIVE.RTMP.PORT, CONFIG.LIVE.RTMP.HOSTNAME)
    }

    if (CONFIG.LIVE.RTMPS.ENABLED) {
      logger.info('Running RTMPS server on port %d', CONFIG.LIVE.RTMPS.PORT)

      const [ key, cert ] = await Promise.all([
        readFile(CONFIG.LIVE.RTMPS.KEY_FILE),
        readFile(CONFIG.LIVE.RTMPS.CERT_FILE)
      ])
      const serverOptions = { key, cert }

      this.rtmpsServer = createServerTLS(serverOptions, socket => {
        const session = new NodeRtmpSession(config, socket)

        session.inputOriginLocalUrl = 'rtmps://127.0.0.1:' + CONFIG.LIVE.RTMPS.PORT
        session.inputOriginPublicUrl = WEBSERVER.RTMPS_URL
        this.runRTMPSession(session)
      })

      this.rtmpsServer.on('error', err => {
        logger.error('Cannot run RTMPS server.', { err })
      })

      this.rtmpsServer.listen(CONFIG.LIVE.RTMPS.PORT, CONFIG.LIVE.RTMPS.HOSTNAME)
    }
  }

  // node-media-server doesn't catch errors thrown when handling packets of an RTMP client
  private runRTMPSession (session: NodeRtmpSession) {
    const onSocketData = session.onSocketData

    session.onSocketData = function (this: NodeRtmpSession, data: Buffer) {
      try {
        return onSocketData.call(this, data)
      } catch (err) {
        logger.warn('Error in RTMP session %s, closing it.', this.id, { err })

        try {
          this.stop()
        } catch (stopErr) {
          logger.error('Cannot stop RTMP session %s.', this.id, { err: stopErr })

          this.socket.destroy()
        }
      }
    }

    session.run()
  }

  stop () {
    this.running = false

    if (this.rtmpServer) {
      logger.info('Stopping RTMP server.')

      this.rtmpServer.close()
      this.rtmpServer = undefined
    }

    if (this.rtmpsServer) {
      logger.info('Stopping RTMPS server.')

      this.rtmpsServer.close()
      this.rtmpsServer = undefined
    }

    // Sessions is an object
    this.getContext().sessions.forEach((session: any) => {
      if (session instanceof NodeRtmpSession) {
        session.stop()
      }
    })
  }

  hasSession (sessionId: string) {
    return this.getContext().sessions.has(sessionId)
  }

  // Previews don't use the files of the live, so they are not considered as sessions
  hasSessionOfVideo (videoUUID: string) {
    return this.videoSessions.has(videoUUID) && !this.previews.has(videoUUID)
  }

  // ---------------------------------------------------------------------------
  // Preview
  // ---------------------------------------------------------------------------

  async getPreviewInformation (video: MVideo, videoLive: MVideoLive): Promise<LiveVideoPreview> {
    const preview = this.previews.get(video.uuid)

    return {
      permanentLive: videoLive.permanentLive,
      previewBeforeLive: videoLive.previewBeforeLive,
      onAir: videoLive.onAir,
      status: this.getPreviewStatus(video, videoLive),
      playable: await preview?.session.isPlayable() ?? false,
      failed: preview?.session.hasFailed() ?? false
    }
  }

  private getPreviewStatus (video: MVideo, videoLive: MVideoLive): LiveVideoPreviewStatus {
    if (this.previews.has(video.uuid)) return 'preview'
    if (this.returnsToPreview.has(video.uuid)) return 'starting-preview'
    if (!this.videoSessions.has(video.uuid)) return 'offline'
    if (video.state === VideoState.PUBLISHED) return 'live'

    return videoLive.isInPreviewMode()
      ? 'starting-preview'
      : 'going-live'
  }

  // Returns undefined if the user cannot see the preview
  getPreviewDirectory (videoUUID: string, userId: number) {
    const session = this.previews.get(videoUUID)?.session
    if (session?.ownerUserId !== userId) return undefined

    return session.getDirectory()
  }

  // Start the live from now, with the stream that is being previewed
  // Returns false if there is no preview, or if the live cannot be streamed anymore
  async goLiveFromPreview (videoUUID: string) {
    const preview = this.previews.get(videoUUID)
    if (!preview) return false

    // Settings may have changed since the beginning of the preview
    const videoLive = await VideoLiveModel.loadByStreamKey(preview.session.streamKey)
    if (!videoLive || videoLive.Video.isBlacklisted()) return false

    const user = await UserModel.loadByLiveId(videoLive.id)

    // Before starting the live: if the stream is interrupted now, it has to go live when it comes back
    await VideoLiveModel.setOnAir(videoLive.id, true)
    videoLive.onAir = true

    // The stream was interrupted, or the live is already starting
    if (this.previews.get(videoUUID) !== preview) return true

    this.previews.delete(videoUUID)
    preview.session.stop()

    const { sessionId } = preview.session

    logger.info('Going live from the preview of video %s.', videoUUID)

    // Don't wait for the start of the live
    this.startLive({ sessionId, videoLive, user, input: preview.input, ...preview.urls })
      .catch(err => {
        logger.error('Cannot go live from the preview of video %s.', videoUUID, { err })

        // The streaming software will reconnect
        this.releaseSession(videoUUID, sessionId)
      })

    return true
  }

  // Hide the stream from viewers. The current live session is ended, and the stream is previewed if it's still running
  async returnToPreview (videoLive: MVideoLive, videoUUID: string) {
    await VideoLiveModel.setOnAir(videoLive.id, false)

    if (this.previews.has(videoUUID)) return

    const sessionId = this.videoSessions.get(videoUUID)
    if (!sessionId) return

    const muxingSession = this.muxingSessions.get(sessionId)

    // The live is still being set up: close the connection, the streaming software will reconnect and be previewed
    if (!muxingSession) {
      await this.stopLocalSessionOfVideo({ videoUUID, error: null })
      return
    }

    logger.info('Going back to preview for video %s.', videoUUID)

    this.videoSessions.delete(videoUUID)
    this.returnsToPreview.set(videoUUID, { sessionId, ...muxingSession.getInputInformation() })

    try {
      await this.saveEndingSession({ videoUUID, error: null })
    } catch (err) {
      logger.error('Cannot save ending session.', { err })
    }

    // Keep the RTMP session: the preview is started when the live is cleaned up
    muxingSession.abort()
  }

  private async previewAfterLiveCleanup (videoUUID: string, sessionId: string) {
    const options = this.returnsToPreview.get(videoUUID)
    if (options?.sessionId !== sessionId) return

    this.returnsToPreview.delete(videoUUID)

    // The stream has been interrupted, or it has already been replaced by another one
    if (!this.hasSession(sessionId)) return
    if (this.videoSessions.has(videoUUID)) return this.abortSession(sessionId)

    this.videoSessions.set(videoUUID, sessionId)

    try {
      const video = await VideoModel.load(videoUUID)
      const videoLive = video
        ? await VideoLiveModel.loadByVideoId(video.id)
        : undefined

      // Deleted, finished or changed in the meantime
      // Close the connection, so a new one goes through all the checks we do when a stream starts
      if (video?.state !== VideoState.WAITING_FOR_LIVE || !videoLive?.isInPreviewMode()) {
        return this.releaseSession(videoUUID, sessionId)
      }

      const user = await UserModel.loadByLiveId(videoLive.id)
      if (this.isSetupCancelled(videoUUID, sessionId)) return

      this.startPreview({ sessionId, videoUUID, user, streamKey: videoLive.streamKey, input: options.input, urls: options.urls })
    } catch (err) {
      this.releaseSession(videoUUID, sessionId)

      throw err
    }
  }

  private startPreview (options: {
    sessionId: string
    videoUUID: string
    streamKey: string
    user: MUser
    input: LiveInput
    urls: LiveInputUrls
  }) {
    const { sessionId, videoUUID, streamKey, user, input, urls } = options

    const session = new PreviewSession({ sessionId, videoUUID, streamKey, ownerUserId: user.id, inputLocalUrl: urls.inputLocalUrl })
    this.previews.set(videoUUID, { session, input, urls })

    session.run()
      .catch(err => logger.error('Cannot run live preview of video %s.', videoUUID, { err }))
  }

  private stopPreviewOfSession (sessionId: string) {
    for (const [ videoUUID, { session } ] of this.previews) {
      if (session.sessionId !== sessionId) continue

      this.previews.delete(videoUUID)
      session.stop()
    }
  }

  // ---------------------------------------------------------------------------

  // Live sessions only exist in the primary process, the one running the RTMP server
  // The other processes of the platform ask it to stop a session through Redis
  async listenForSessionStopRequests () {
    await RedisChannels.liveSessionStop.subscribe(payload => {
      if (!payload?.videoUUID) return

      return this.stopLocalSessionOfVideo(payload)
        .catch(err => logger.error('Cannot stop session of video %s requested by another process.', payload.videoUUID, { err }))
    })
  }

  async stopSessionOfVideo (options: LiveSessionStopPayload) {
    if (isSecondaryProcess()) {
      logger.debug('Asking the primary process to stop the live session of video %s', options.videoUUID, { error: options.error })

      await RedisChannels.liveSessionStop.publish(pick(options, [ 'videoUUID', 'error', 'expectedSessionId', 'errorOnReplay' ]))
      return
    }

    return this.stopLocalSessionOfVideo(options)
  }

  private async stopLocalSessionOfVideo (options: LiveSessionStopPayload) {
    const { videoUUID, expectedSessionId, error } = options

    const sessionId = this.videoSessions.get(videoUUID)

    if (!sessionId) {
      logger.debug('No live session to stop for video %s', videoUUID)
      return
    }

    await logger.withContext([ videoUUID ], async () => {
      if (expectedSessionId && expectedSessionId !== sessionId) {
        logger.debug(`No live session ${expectedSessionId} to stop for video ${videoUUID} (current session: ${sessionId})`)
        return
      }

      this.videoSessions.delete(videoUUID)

      logger.info('Stopping live session of video %s', videoUUID, { error })

      // Await the ending session write before tearing down: abortSession() triggers ffmpeg shutdown,
      // which eventually fires 'after-cleanup' and onAfterMuxingCleanup() reading this same row
      // So this write must be committed first to avoid two unsynchronized writers racing on it
      try {
        await this.saveEndingSession(options)
      } catch (err) {
        logger.error('Cannot save ending session.', { err })
      }

      this.abortSession(sessionId)
    })
  }

  private getContext () {
    return context
  }

  // Don't remove the cleanup of a more recent session of the same video
  private deleteSessionCleanup (videoUUID: string, sessionId: string) {
    if (this.sessionCleanups.get(videoUUID)?.sessionId !== sessionId) return

    this.sessionCleanups.delete(videoUUID)
  }

  // A video is owned by an RTMP session only while videoSessions points to it
  // donePublish or stopSessionOfVideo can release it while the live is set up, and a new session can then take it
  private ownsVideo (videoUUID: string, sessionId: string) {
    return this.videoSessions.get(videoUUID) === sessionId
  }

  private releaseSession (videoUUID: string, sessionId: string) {
    if (this.ownsVideo(videoUUID, sessionId)) this.videoSessions.delete(videoUUID)

    this.abortSession(sessionId)
  }

  // Check after slow setup steps, so we don't start a live nobody streams to anymore
  private isSetupCancelled (videoUUID: string, sessionId: string) {
    if (this.ownsVideo(videoUUID, sessionId)) return false

    logger.info('RTMP session %s of video %s ended before its live started.', sessionId, videoUUID)

    this.abortSession(sessionId)

    return true
  }

  private abortSession (sessionId: string) {
    this.stopPreviewOfSession(sessionId)

    const session = this.getContext().sessions.get(sessionId)
    if (session) {
      session.stop()
      this.getContext().sessions.delete(sessionId)
    }

    const muxingSession = this.muxingSessions.get(sessionId)
    if (muxingSession) {
      // Muxing session will fire and event so we correctly cleanup the session
      muxingSession.abort()

      this.muxingSessions.delete(sessionId)
    }
  }

  private async handleSession (options: {
    sessionId: string
    inputLocalUrl: string
    inputPublicUrl: string
    streamKey: string
  }) {
    const { inputLocalUrl, inputPublicUrl, sessionId, streamKey } = options

    logger.debug(`Handling session ${sessionId}`)

    const videoLive = await VideoLiveModel.loadByStreamKey(streamKey)
    if (!videoLive) {
      // Don't log the stream key, which is a long lived secret
      logger.warn('Unknown live video stream key.')
      return this.abortSession(sessionId)
    }

    const video = videoLive.Video

    await logger.withContext([ video.uuid ], async () => {
      if (video.isBlacklisted()) {
        logger.warn('Video is blacklisted. Refusing stream of video %s.', video.uuid)
        return this.abortSession(sessionId)
      }

      const user = await UserModel.loadByLiveId(videoLive.id)
      if (user.blocked) {
        logger.warn('User is blocked. Refusing stream of video %s.', video.uuid)
        return this.abortSession(sessionId)
      }

      if (this.videoSessions.has(video.uuid)) {
        logger.warn(`Video ${video.uuid} has already a live session ${this.videoSessions.get(video.uuid)}. Refusing stream.`)
        return this.abortSession(sessionId)
      }

      this.videoSessions.set(video.uuid, sessionId)

      if (videoLive.isInPreviewMode()) {
        const urls = { inputLocalUrl, inputPublicUrl }
        const input = await this.probeLiveInput({ sessionId, video, inputLocalUrl })
        if (!input) return

        this.startPreview({ sessionId, videoUUID: video.uuid, user, streamKey, input, urls })
        return
      }

      return this.startLive({ sessionId, videoLive, user, inputLocalUrl, inputPublicUrl })
    })
  }

  // The RTMP session must own the video
  private async startLive (
    options: LiveInputUrls & {
      sessionId: string
      videoLive: MVideoLiveVideoWithSetting
      user: MUser
      input?: LiveInput // Probed if not provided
    }
  ) {
    const { sessionId, videoLive, user, inputLocalUrl, inputPublicUrl } = options
    const video = videoLive.Video

    await logger.withContext([ video.uuid ], async () => {
      const previous = this.sessionCleanups.get(video.uuid)

      let endSetupCleanup: () => void
      const setupCleanup = new Promise<void>(res => {
        endSetupCleanup = res
      })
      this.sessionCleanups.set(video.uuid, { sessionId, cleanup: setupCleanup })

      try {
        if (videoLive.saveReplay && await isUserQuotaValid({ channelUserId: user.id, uploadSize: 1000 }) !== true) {
          logger.warn('User quota exceeded. Refusing stream of video %s.', video.uuid)

          try {
            await this.saveEndingSession({ videoUUID: video.uuid, error: LiveVideoError.QUOTA_EXCEEDED })
          } catch (err) {
            logger.error('Cannot save ending session of live with quota exceeded error.', { err })
          }

          return this.releaseSession(video.uuid, sessionId)
        }

        if (previous) {
          logger.info(
            'Waiting for the previous live session %s of video %s to be cleaned up.',
            previous.sessionId,
            video.uuid
          )

          // Never block this live forever if the previous cleanup is stuck (a hanging object storage upload for example)
          try {
            await timeoutPromise(previous.cleanup, VIDEO_LIVE.PREVIOUS_SESSION_CLEANUP_TIMEOUT)
          } catch (err) {
            logger.warn(
              'Previous live session %s of video %s is still not cleaned up, starting the new session anyway.',
              previous.sessionId,
              video.uuid,
              { err }
            )
          }
        }

        // Cleanup old potential live (could happen with a permanent live)
        // Under the lock, so we don't race with the ending job of the previous session, that cleans up the same files
        const liveFilesReleaser = await lockLiveFiles(video.uuid)

        try {
          const oldStreamingPlaylist = await VideoStreamingPlaylistModel.loadHLSByVideo(video.id)
          if (oldStreamingPlaylist) {
            if (!videoLive.permanentLive) throw new Error('Found previous session in a non permanent live: ' + video.uuid)

            PeerTubeSocket.Instance.sendVideoForceEnd(video)

            await cleanupAndDestroyPermanentLive(video, oldStreamingPlaylist)
          }
        } finally {
          liveFilesReleaser()
        }
      } catch (err) {
        if (this.ownsVideo(video.uuid, sessionId)) this.videoSessions.delete(video.uuid)

        throw err
      } finally {
        // This session doesn't touch the live files anymore until its muxing session, that registers its own cleanup
        endSetupCleanup()
        this.deleteSessionCleanup(video.uuid, sessionId)
      }

      if (this.isSetupCancelled(video.uuid, sessionId)) return

      const input = options.input ?? await this.probeLiveInput({ sessionId, video, inputLocalUrl })
      if (!input) return

      return this.runMuxingSession({ sessionId, videoLive, user, inputLocalUrl, inputPublicUrl, ...input })
    })
  }

  // Returns undefined and releases the RTMP session if the live cannot be started with this input
  private async probeLiveInput (options: {
    sessionId: string
    video: MVideo
    inputLocalUrl: string
  }): Promise<LiveInput | undefined> {
    const { sessionId, video, inputLocalUrl } = options

    logger.debug('Probing live input of video %s', video.uuid)

    const now = Date.now()
    let probe: FfprobeData

    try {
      probe = await ffprobePromise(inputLocalUrl)
    } catch (err) {
      // The error contains the input URL
      if (typeof err?.message === 'string') err.message = redactRTMPStreamKeys(err.message)
      logger.error('Cannot probe live input of video %s', video.uuid, { err })

      this.releaseSession(video.uuid, sessionId)
      return undefined
    }

    const [ { resolution, ratio }, fps, bitrate, hasAudio, hasVideo ] = await Promise.all([
      getVideoStreamDimensionsInfo(inputLocalUrl, probe),
      getVideoStreamFPS(inputLocalUrl, probe),
      getVideoStreamBitrate(inputLocalUrl, probe),
      hasAudioStream(inputLocalUrl, probe),
      hasVideoStream(inputLocalUrl, probe)
    ])

    if (!hasAudio && !hasVideo) {
      logger.warn('Not audio and video streams were found for video %s. Refusing stream of session %s.', video.uuid, sessionId)

      this.releaseSession(video.uuid, sessionId)
      return undefined
    }

    logger.info(
      'Live input of video %s probing took %d ms (bitrate: %d, fps: %d, resolution: %d)',
      video.uuid,
      Date.now() - now,
      bitrate,
      fps,
      resolution
    )

    const allResolutions = await Hooks.wrapObject(
      this.buildAllResolutionsToTranscode(resolution, hasAudio),
      'filter:transcoding.auto.resolutions-to-transcode.result',
      { video }
    )

    if (!hasAudio && allResolutions.length === 1 && allResolutions[0] === VideoResolution.H_NOVIDEO) {
      logger.warn(
        'Cannot stream live to audio only because no video stream is available for video %s. Refusing stream of session %s.',
        video.uuid,
        sessionId
      )

      this.releaseSession(video.uuid, sessionId)
      return undefined
    }

    if (this.isSetupCancelled(video.uuid, sessionId)) return undefined

    logger.info('Handling live video of original resolution %d.', resolution, { allResolutions })

    return {
      fps,
      bitrate,
      ratio,

      inputResolution: resolution,
      allResolutions,

      hasAudio,
      hasVideo,
      probe
    }
  }

  private async runMuxingSession (
    options: LiveInput & LiveInputUrls & {
      sessionId: string
      videoLive: MVideoLiveVideoWithSetting
      user: MUser
    }
  ) {
    const { sessionId, videoLive, user, ratio, allResolutions } = options
    const videoUUID = videoLive.Video.uuid

    const audioOnlyOutput = allResolutions.every(r => r === VideoResolution.H_NOVIDEO)

    let liveSession: VideoLiveSessionModel
    try {
      liveSession = await this.saveStartingSession(videoLive)
    } catch (err) {
      logger.error('Cannot save starting live session.', { err })

      return this.releaseSession(videoUUID, sessionId)
    }

    if (this.isSetupCancelled(videoUUID, sessionId)) {
      await liveSession.destroy()
        .catch(err => logger.error('Cannot destroy unused live session of video %s.', videoUUID, { err }))

      return
    }

    LiveQuotaStore.Instance.addNewLive(user.id, sessionId)

    const muxingSession = new MuxingSession({
      context: this.getContext(),
      sessionId,
      videoLive,
      user,

      ...pick(options, [
        'inputLocalUrl',
        'inputPublicUrl',
        'inputResolution',
        'bitrate',
        'ratio',
        'fps',
        'allResolutions',
        'hasAudio',
        'hasVideo',
        'probe'
      ])
    })

    // Track the cleanup from the session creation: a new session must not write in the live directory before this one flushed its files
    this.sessionCleanups.set(videoUUID, { sessionId, cleanup: muxingSession.waitForCleanup() })

    muxingSession.on('live-ready', () => this.publishAndFederateLive({ live: videoLive, ratio, audioOnlyOutput }))

    const safeStopSession = (error: LiveVideoErrorType) => {
      this.stopSessionOfVideo({ videoUUID, error })
        .catch(err => logger.error('Cannot stop session of video ' + videoUUID, { err }))
    }

    muxingSession.on('bad-socket-health', ({ videoUUID }) => {
      logger.error(
        'Too much data in client socket stream (ffmpeg is too slow to transcode the video).' +
          ' Stopping session of video %s.',
        videoUUID
      )

      safeStopSession(LiveVideoError.BAD_SOCKET_HEALTH)
    })

    muxingSession.on('duration-exceeded', ({ videoUUID }) => {
      logger.info('Stopping session of %s: max duration exceeded.', videoUUID)

      safeStopSession(LiveVideoError.DURATION_EXCEEDED)
    })

    muxingSession.on('quota-exceeded', ({ videoUUID }) => {
      logger.info('Stopping session of %s: user quota exceeded.', videoUUID)

      safeStopSession(LiveVideoError.QUOTA_EXCEEDED)
    })

    muxingSession.on('transcoding-error', () => {
      safeStopSession(LiveVideoError.FFMPEG_ERROR)
    })

    muxingSession.on('transcoding-end', ({ videoUUID }) => {
      this.onMuxingFFmpegEnd(videoUUID, sessionId)
    })

    muxingSession.on('after-cleanup', ({ videoUUID }) => {
      this.muxingSessions.delete(sessionId)
      this.deleteSessionCleanup(videoUUID, sessionId)

      LiveQuotaStore.Instance.removeLive(user.id, sessionId)

      muxingSession.destroy()

      return this.onAfterMuxingCleanup({ videoUUID, liveSessionId: liveSession.id })
        .then(() => this.previewAfterLiveCleanup(videoUUID, sessionId))
        .catch(err => logger.error('Error in end transmuxing.', { err }))
    })

    this.muxingSessions.set(sessionId, muxingSession)

    muxingSession.runMuxing()
      .catch(err => {
        logger.error('Cannot run muxing.', { err })

        this.muxingSessions.delete(sessionId)
        this.deleteSessionCleanup(videoUUID, sessionId)

        LiveQuotaStore.Instance.removeLive(user.id, sessionId)

        // Resolves the cleanup promise, so a new session of this permanent live is not blocked
        muxingSession.destroy()

        // Its cleanup will never run, so don't wait for it to preview the stream
        if (this.returnsToPreview.get(videoUUID)?.sessionId === sessionId) {
          this.returnsToPreview.delete(videoUUID)
          this.abortSession(sessionId)
        }

        this.stopSessionOfVideo({
          videoUUID,
          error: err.liveVideoErrorCode || LiveVideoError.UNKNOWN_ERROR,
          errorOnReplay: true // Replay cannot be processed as muxing session failed directly
        }).catch(stopErr => logger.error('Cannot stop session of video %s.', videoUUID, { err: stopErr }))
      })
  }

  private async publishAndFederateLive (options: {
    live: MVideoLiveVideo
    audioOnlyOutput: boolean
    ratio: number
  }) {
    const { live, ratio, audioOnlyOutput } = options

    const videoId = live.videoId

    try {
      const video = await VideoModel.loadFull(videoId)

      // The permanent live has been finished by its owner while this session was starting
      if (video.state === VideoState.LIVE_ENDED) {
        logger.info('Live %s is finished, stopping its new session.', video.url)

        await this.stopSessionOfVideo({ videoUUID: video.uuid, error: null })
        return
      }

      logger.info('Will publish and federate live %s.', video.url)

      video.state = VideoState.PUBLISHED

      const now = new Date()
      video.publishedAt = now

      video.aspectRatio = audioOnlyOutput
        ? 0
        : ratio

      await video.save()

      live.Video = video

      await wait(getLiveSegmentTime(live.latencyMode) * 1000 * VIDEO_LIVE.EDGE_LIVE_DELAY_SEGMENTS_NOTIFICATION)

      // The owner went back to preview: don't notify users of a live they cannot see
      const refreshedLive = await VideoLiveModel.loadByVideoId(videoId)
      if (!refreshedLive || (refreshedLive.isInPreviewMode() && live.onAir)) return

      scheduleVideoFederation({ video })

      Notifier.Instance.notifyOnNewVideoOrLiveIfNeeded(video)
      PeerTubeSocket.Instance.sendVideoLiveNewState(video)

      Hooks.runAction('action:live.video.state.updated', { video })
    } catch (err) {
      logger.error('Cannot save/federate live video %d.', videoId, { err })
    }
  }

  private onMuxingFFmpegEnd (videoUUID: string, sessionId: string) {
    // Session already cleaned up, or a more recent session of this permanent live already registered itself:
    // the transcoding process of an ending session can exit long after the next one started
    if (this.videoSessions.get(videoUUID) !== sessionId) return

    this.videoSessions.delete(videoUUID)

    this.saveEndingSession({ videoUUID, error: null })
      .catch(err => logger.error('Cannot save ending session.', { err }))
  }

  private async onAfterMuxingCleanup (options: {
    videoUUID: string
    liveSessionId?: number
    cleanupNow?: boolean // Default false
  }) {
    const { videoUUID, liveSessionId, cleanupNow = false } = options

    logger.debug('Live of video %s has been cleaned up. Moving to its next state.', videoUUID)

    try {
      const fullVideo = await VideoModel.loadFull(videoUUID)
      if (!fullVideo) {
        await removeLiveDirectoriesOfDeletedVideo(videoUUID)
        return
      }

      const live = await VideoLiveModel.loadByVideoId(fullVideo.id)

      // Always reload from DB instead of reusing a caller-held instance to prevent concurrency issues
      const liveSession = liveSessionId
        ? await VideoLiveSessionModel.load(liveSessionId)
        : await VideoLiveSessionModel.findLatestSessionOf(fullVideo.id)

      // On server restart during a live
      if (!liveSession.endDate) {
        liveSession.endDate = new Date()
        await liveSession.save()
      }

      let replayDirectory = live.saveReplay
        ? await this.findReplayDirectory(fullVideo)
        : undefined

      // Keep the recording until the live is finished, instead of creating a replay for this session
      // Save it before updating the video state, so the live can be finished as soon as it's not streaming anymore
      if (replayDirectory && live.hasCombinedReplay()) {
        // Can be the directory of a previous session if this one failed before creating its own directory
        if (!await VideoLiveSessionModel.hasPendingReplayDirectory(fullVideo.id, replayDirectory)) {
          liveSession.pendingReplayDirectory = replayDirectory
          await liveSession.save()
        }

        replayDirectory = undefined
      }

      JobQueue.Instance.createJobAsync({
        type: 'video-live-ending',
        payload: {
          videoId: fullVideo.id,
          videoUUID: fullVideo.uuid,

          replayDirectory,

          liveSessionId: liveSession.id,
          streamingPlaylistId: fullVideo.getHLSPlaylist()?.id,

          publishedAt: fullVideo.publishedAt.toISOString()
        },

        delay: cleanupNow
          ? 0
          : VIDEO_LIVE.CLEANUP_DELAY
      })

      // Don't reopen a permanent live that has been finished by its owner while this session was starting
      fullVideo.state = live.permanentLive && fullVideo.state !== VideoState.LIVE_ENDED
        ? VideoState.WAITING_FOR_LIVE
        : VideoState.LIVE_ENDED

      await fullVideo.save()

      PeerTubeSocket.Instance.sendVideoLiveNewState(fullVideo)

      scheduleVideoFederation({ video: fullVideo })

      Hooks.runAction('action:live.video.state.updated', { video: fullVideo })
    } catch (err) {
      logger.error('Cannot save/federate new video state of live streaming of video %s.', videoUUID, { err })
    }
  }

  private async handleBrokenLives () {
    await RunnerJobModel.cancelAllNonFinishedJobs({ type: 'live-rtmp-hls-transcoding' })

    const videoUUIDs = await VideoModel.listPublishedLiveUUIDs()

    for (const uuid of videoUUIDs) {
      await logger.withContext([ uuid ], async () => {
        await this.onAfterMuxingCleanup({ videoUUID: uuid, cleanupNow: true })
      })
    }
  }

  private async findReplayDirectory (video: MVideo) {
    const directory = getLiveReplayBaseDirectory(video)
    if (!(await pathExists(directory))) return undefined

    const files = await readdir(directory)

    if (files.length === 0) return undefined

    return files.sort().reverse()[0]
  }

  private buildAllResolutionsToTranscode (originResolution: number, hasAudio: boolean) {
    if (!CONFIG.LIVE.TRANSCODING.ENABLED) return [ originResolution ]

    const includeInput = CONFIG.LIVE.TRANSCODING.ALWAYS_TRANSCODE_ORIGINAL_RESOLUTION

    const resolutionsEnabled = computeResolutionsToTranscode({
      input: originResolution,
      type: 'live',
      includeInput,
      strictLower: false,
      hasAudio
    })

    if (hasAudio && resolutionsEnabled.length !== 0 && !resolutionsEnabled.includes(VideoResolution.H_NOVIDEO)) {
      resolutionsEnabled.push(VideoResolution.H_NOVIDEO)
    }

    if (resolutionsEnabled.length === 0) return [ originResolution ]

    return resolutionsEnabled
  }

  private saveStartingSession (videoLive: MVideoLiveVideoWithSetting) {
    const replaySettings = videoLive.saveReplay
      ? new VideoLiveReplaySettingModel({
        privacy: videoLive.ReplaySetting.privacy
      })
      : null

    return retryTransactionWrapper(() => {
      return runTransaction(async t => {
        if (videoLive.saveReplay) {
          await replaySettings.save({ transaction: t })
        }

        return VideoLiveSessionModel.create({
          startDate: new Date(),
          liveVideoId: videoLive.videoId,
          saveReplay: videoLive.saveReplay,
          replaySettingId: videoLive.saveReplay ? replaySettings.id : null,
          endingProcessed: false
        }, { transaction: t })
      })
    })
  }

  private async saveEndingSession (options: {
    videoUUID: string
    error: LiveVideoErrorType | null
    errorOnReplay?: boolean
  }) {
    const { videoUUID, error, errorOnReplay } = options

    const liveSession = await VideoLiveSessionModel.findCurrentSessionOf(videoUUID)
    if (!liveSession) return

    liveSession.endDate = new Date()
    liveSession.error = error

    if (errorOnReplay === true) {
      liveSession.endingProcessed = true
    }

    return liveSession.save()
  }

  static get Instance () {
    return this.instance || (this.instance = new this())
  }
}

// ---------------------------------------------------------------------------

export {
  LiveManager
}
