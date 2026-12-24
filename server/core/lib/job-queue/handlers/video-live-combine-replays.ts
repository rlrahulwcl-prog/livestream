import {
  FFmpegReplay,
  ffprobePromise,
  getStreamsSignature,
  getVideoStreamDimensionsInfo,
  getVideoStreamFPS,
  hasAudioStream,
  hasVideoStream
} from '@peertube/peertube-ffmpeg'
import { VideoLiveCombineReplaysPayload } from '@peertube/peertube-models'
import { getFFmpegCommandWrapperOptions } from '@server/helpers/ffmpeg/index.js'
import { CONFIG } from '@server/initializers/config.js'
import { DIRECTORIES, VIDEO_LIVE } from '@server/initializers/constants.js'
import { VideoLiveSessionModel } from '@server/models/video/video-live-session.js'
import { VideoModel } from '@server/models/video/video.js'
import { MVideo, MVideoLiveSession } from '@server/types/models/index.js'
import { Job } from 'bullmq'
import { createReadStream, createWriteStream } from 'fs'
import { ensureDir, pathExists, remove } from 'fs-extra/esm'
import { readdir, rmdir } from 'fs/promises'
import { join } from 'path'
import { pipeline } from 'stream/promises'
import { createLogger } from '../../../helpers/logger.js'
import { prepareReplayFileOfVideo, saveReplayToExternalVideo } from './video-live-ending.js'

const logger = createLogger('live', 'job')

// Small margin so the timestamps of a session never overlap the ones of the previous session
const SESSIONS_MARGIN_SECONDS = 0.05

type RecordingFile = {
  path: string
  signature: string

  hasVideo: boolean
  hasAudio: boolean

  width: number
  height: number
  resolution: number
  fps: number
}

type Recording = {
  files: RecordingFile[]

  // Clock of the files: they can start at different times if audio and video are separated
  start: number
  end: number

  // To add to the timestamps so this recording starts at the end of the previous one
  offset: number
}

export async function processVideoLiveCombineReplays (job: Job, abortSignal?: AbortSignal) {
  const { videoUUID, liveSessionIds } = job.data as VideoLiveCombineReplaysPayload

  await logger.withContext([ videoUUID ], async () => {
    logger.info('Combining replays of live %s in job %s.', videoUUID, job.id, { liveSessionIds })

    const liveVideo = await VideoModel.load(videoUUID)
    if (!liveVideo) {
      logger.info('Live %s does not exist anymore, cannot combine its replays.', videoUUID)
      return
    }

    const liveSessions = await VideoLiveSessionModel.listPendingReplaysByIds(liveVideo.id, liveSessionIds)
    if (liveSessions.length === 0) {
      logger.info('Replays of live %s are already combined.', videoUUID)
      return
    }

    await removeUnfinishedReplays(liveSessions)

    const directories = await listReplayDirectories(liveVideo, liveSessions)
    const recordings = await loadRecordings(directories)

    if (recordings.length === 0) {
      logger.warn('No recordings found for the sessions of live %s, skipping combined replay creation.', videoUUID)

      await cleanupRecordings({ liveVideo, liveSessions, directories })
      return
    }

    const tmpDirectory = join(CONFIG.STORAGE.TMP_DIR, `combine-replays-${videoUUID}-${job.id}`)
    await remove(tmpDirectory)
    await ensureDir(tmpDirectory)

    try {
      await saveReplayToExternalVideo({
        liveVideo,
        liveSessions,
        publishedAt: liveSessions[0].startDate.toISOString(),

        assignReplayFiles: async replayVideo => {
          try {
            await assignCombinedRecordings({ replayVideo, recordings, tmpDirectory, abortSignal })
          } catch (err) {
            // Keep the recordings, so we can try again
            await removeReplayVideo(replayVideo.id)

            throw err
          }
        },

        cleanupReplayFiles: () => cleanupRecordings({ liveVideo, liveSessions, directories })
      })
    } finally {
      await remove(tmpDirectory)
    }
  })
}

// The recordings are still there: let the user or the scheduler try again
export async function onVideoLiveCombineReplaysFailure (job: Job) {
  const { liveSessionIds } = job.data as VideoLiveCombineReplaysPayload

  await VideoLiveSessionModel.releasePendingReplays(liveSessionIds)
}

// ---------------------------------------------------------------------------
// Private
// ---------------------------------------------------------------------------

// The server may have been stopped during a previous attempt
async function removeUnfinishedReplays (liveSessions: MVideoLiveSession[]) {
  const replayIds = new Set(liveSessions.map(s => s.replayVideoId).filter(id => !!id))

  for (const replayId of replayIds) {
    await removeReplayVideo(replayId)
  }

  for (const liveSession of liveSessions) {
    liveSession.replayVideoId = null
  }
}

async function removeReplayVideo (id: number) {
  const video = await VideoModel.loadFull(id)
  if (!video) return

  logger.info('Removing unfinished combined replay %s.', video.uuid)

  await video.destroy()
}

async function listReplayDirectories (liveVideo: MVideo, liveSessions: MVideoLiveSession[]) {
  const directories: string[] = []

  for (const { pendingReplayDirectory } of liveSessions) {
    // Recordings are not moved if the privacy of the live is updated between two sessions, so check the two directories
    for (const base of [ DIRECTORIES.HLS_STREAMING_PLAYLIST.PUBLIC, DIRECTORIES.HLS_STREAMING_PLAYLIST.PRIVATE ]) {
      const directory = join(base, liveVideo.uuid, VIDEO_LIVE.REPLAY_DIRECTORY, pendingReplayDirectory)

      if (await pathExists(directory)) directories.push(directory)
    }
  }

  return directories
}

async function cleanupRecordings (options: {
  liveVideo: MVideo
  liveSessions: MVideoLiveSession[]
  directories: string[]
}) {
  const { liveVideo, liveSessions, directories } = options

  // Update the database first, so we never try to combine removed recordings
  for (const liveSession of liveSessions) {
    liveSession.pendingReplayDirectory = null
    liveSession.combineRequestedAt = null
    await liveSession.save()
  }

  for (const directory of directories) {
    logger.info('Removing replay directory %s.', directory)

    await remove(directory)
  }

  // Remove parent directories if they are empty: a new session may have started in the live
  for (const base of [ DIRECTORIES.HLS_STREAMING_PLAYLIST.PUBLIC, DIRECTORIES.HLS_STREAMING_PLAYLIST.PRIVATE ]) {
    try {
      await rmdir(join(base, liveVideo.uuid, VIDEO_LIVE.REPLAY_DIRECTORY))
    } catch (err) {
      logger.debug('Cannot remove live replay base directory', { err })
    }
  }
}

// ---------------------------------------------------------------------------

async function loadRecordings (directories: string[]) {
  const recordings: Recording[] = []

  for (const directory of directories) {
    const files: RecordingFile[] = []
    let start = Infinity
    let end = -Infinity

    for (const filename of (await readdir(directory)).sort()) {
      const path = join(directory, filename)

      try {
        const probe = await ffprobePromise(path)
        const fileStart = Number(probe.format.start_time)
        const fileDuration = Number(probe.format.duration)

        if (!Number.isFinite(fileStart) || !Number.isFinite(fileDuration) || fileDuration <= 0) {
          throw new Error('Invalid start time or duration')
        }

        const { width, height, resolution } = await getVideoStreamDimensionsInfo(path, probe)

        files.push({
          path,
          signature: await getStreamsSignature(path),
          hasVideo: await hasVideoStream(path, probe),
          hasAudio: await hasAudioStream(path, probe),
          width,
          height,
          resolution,
          fps: await getVideoStreamFPS(path, probe)
        })

        start = Math.min(start, fileStart)
        end = Math.max(end, fileStart + fileDuration)
      } catch (err) {
        // The session can be too short to have a valid recording
        logger.warn('Ignoring invalid live recording %s.', path, { err })
      }
    }

    if (files.length === 0) continue

    const previous = recordings[recordings.length - 1]
    const offset = previous
      ? previous.end + previous.offset + SESSIONS_MARGIN_SECONDS - start
      : 0

    recordings.push({ files, start, end, offset })
  }

  return recordings
}

async function assignCombinedRecordings (options: {
  replayVideo: MVideo
  recordings: Recording[]
  tmpDirectory: string
  abortSignal: AbortSignal
}) {
  const { replayVideo, recordings, tmpDirectory, abortSignal } = options

  const signatures = getCommonSignatures(recordings)

  // Process files one by one to limit disk usage
  const assignFile = async (buildPart: (recording: Recording, outputPath: string) => Promise<void>) => {
    const combinedPath = join(tmpDirectory, 'combined.ts')
    const partPath = join(tmpDirectory, 'part.ts')

    for (const recording of recordings) {
      abortSignal?.throwIfAborted()

      await buildPart(recording, partPath)
      await pipeline(createReadStream(partPath), createWriteStream(combinedPath, { flags: 'a' }))
      await remove(partPath)
    }

    const { generateHLS } = await prepareReplayFileOfVideo({ video: replayVideo, concatenatedTsFilePath: combinedPath })
    await generateHLS()

    await remove(combinedPath)
  }

  if (signatures.length !== 0) {
    logger.info('Combining %d recordings without re-encoding them.', recordings.length, { signatures })

    for (const signature of signatures) {
      await assignFile((recording, outputPath) => {
        return buildFFmpegReplay(abortSignal).shift({
          inputPath: recording.files.find(f => f.signature === signature).path,
          outputPath,
          offsetSeconds: recording.offset
        })
      })
    }

    return
  }

  const allFiles = recordings.flatMap(r => r.files)
  const bestFile = getBestVideoFile(allFiles)
  const fps = Math.max(...allFiles.map(f => f.fps)) || 30

  logger.info('Live sessions have different streams, re-encoding %d recordings to combine them.', recordings.length, { bestFile, fps })

  await assignFile((recording, outputPath) => {
    return buildFFmpegReplay(abortSignal).normalize({
      videoPath: getBestVideoFile(recording.files)?.path,
      audioPath: recording.files.find(f => f.hasAudio)?.path,
      outputPath,

      startSeconds: recording.start,
      durationSeconds: recording.end - recording.start,
      offsetSeconds: recording.offset,

      // H.264 requires even dimensions
      width: toEven(bestFile.width),
      height: toEven(bestFile.height),
      fps
    })
  })
}

// Streams available in all the recordings, that can be combined without re-encoding them
// Returns an empty array if we would lose audio, video or the best resolution of a recording
function getCommonSignatures (recordings: Recording[]) {
  const allFiles = recordings.flatMap(r => r.files)

  const commonFiles = recordings[0].files.filter(f => {
    return recordings.every(r => r.files.some(other => other.signature === f.signature))
  })

  if (allFiles.some(f => f.hasAudio) && !commonFiles.some(f => f.hasAudio)) return []

  const best = getBestVideoFile(allFiles)
  if (best && getBestVideoFile(commonFiles)?.resolution !== best.resolution) return []

  return Array.from(new Set(commonFiles.map(f => f.signature)))
}

function getBestVideoFile (files: RecordingFile[]) {
  return files.filter(f => f.hasVideo)
    .sort((a, b) => b.resolution - a.resolution)[0]
}

function toEven (value: number) {
  return Math.floor(value / 2) * 2
}

function buildFFmpegReplay (abortSignal: AbortSignal) {
  return new FFmpegReplay({ ...getFFmpegCommandWrapperOptions('vod'), abortSignal })
}
