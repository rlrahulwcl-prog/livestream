import { redactRTMPStreamKeys } from '@peertube/peertube-core-utils'
import { FFmpegLive } from '@peertube/peertube-ffmpeg'
import { buildUUID } from '@peertube/peertube-node-utils'
import { getFFmpegCommandWrapperOptions } from '@server/helpers/ffmpeg/index.js'
import { createLogger } from '@server/helpers/logger.js'
import { DIRECTORIES, VIDEO_LIVE } from '@server/initializers/constants.js'
import { FfmpegCommand } from 'fluent-ffmpeg'
import { ensureDir, pathExists, remove } from 'fs-extra/esm'
import { join } from 'path'

const logger = createLogger('live')

const MASTER_PLAYLIST_NAME = 'master.m3u8'

// Private copy of the stream, for the owner of the live only
// It is isolated from the live on purpose: it has its own directory that is not publicly served, is not stored in database
// and is not recorded, so nothing streamed before going live can leak in the live or in its replay
export class PreviewSession {
  readonly sessionId: string
  readonly ownerUserId: number
  readonly streamKey: string

  private readonly videoUUID: string
  private readonly inputLocalUrl: string

  // Don't share it between sessions: the previous one can still write in its directory when a new one starts
  private readonly directory = join(DIRECTORIES.LIVE_PREVIEWS, buildUUID())

  private ffmpegCommand: FfmpegCommand
  private stopped = false
  private failed = false

  constructor (options: {
    sessionId: string
    videoUUID: string
    ownerUserId: number
    streamKey: string
    inputLocalUrl: string
  }) {
    this.sessionId = options.sessionId
    this.videoUUID = options.videoUUID
    this.ownerUserId = options.ownerUserId
    this.streamKey = options.streamKey
    this.inputLocalUrl = options.inputLocalUrl
  }

  async run () {
    try {
      await ensureDir(this.directory)
    } catch (err) {
      logger.error('Cannot create live preview directory of %s.', this.videoUUID, { err })

      this.failed = true
      return
    }

    if (this.stopped) return this.removeDirectory()

    logger.info('Running live preview of %s.', this.videoUUID)

    // Don't transcode the preview: the owner checks what the server receives
    const command = new FFmpegLive(getFFmpegCommandWrapperOptions('live')).getLiveMuxingCommand({
      inputUrl: this.inputLocalUrl,
      outPath: this.directory,
      masterPlaylistName: MASTER_PLAYLIST_NAME,
      segmentListSize: VIDEO_LIVE.PREVIEW.SEGMENTS_LIST_SIZE,
      segmentDuration: VIDEO_LIVE.PREVIEW.SEGMENT_TIME_SECONDS
    })

    // stop() has no effect if it's called before ffmpeg is spawned
    command.on('start', () => {
      if (this.stopped) command.kill('SIGKILL')
    })

    command.on('error', (err, _stdout, stderr) => {
      if (!this.stopped) {
        // They contain the stream key
        if (typeof err?.message === 'string') err.message = redactRTMPStreamKeys(err.message)

        logger.error('Live preview of %s failed.', this.videoUUID, { err, stderr: redactRTMPStreamKeys(stderr) })
      }

      this.onFFmpegExit()
    })

    command.on('end', () => this.onFFmpegExit())

    this.ffmpegCommand = command
    command.run()
  }

  stop () {
    if (this.stopped) return
    this.stopped = true

    logger.info('Stopping live preview of %s.', this.videoUUID)

    // FFmpeg already exited
    if (this.failed) {
      this.removeDirectory()
      return
    }

    // The directory is removed when ffmpeg exited. If it's not started yet, run() removes it
    this.ffmpegCommand?.kill('SIGKILL')
  }

  hasFailed () {
    return this.failed
  }

  isPlayable () {
    if (this.stopped || this.failed) return Promise.resolve(false)

    return pathExists(join(this.directory, MASTER_PLAYLIST_NAME))
  }

  getDirectory () {
    return this.directory
  }

  static isPreviewFilename (filename: string) {
    return filename === MASTER_PLAYLIST_NAME || /^\d+(\.m3u8|-\d+\.ts)$/.test(filename)
  }

  private onFFmpegExit () {
    this.failed = true

    if (this.stopped) this.removeDirectory()
  }

  private removeDirectory () {
    remove(this.directory)
      .catch(err => logger.error('Cannot remove live preview directory %s.', this.directory, { err }))
  }
}
