/* oxlint-disable @typescript-eslint/no-unused-expressions,@typescript-eslint/require-await */

import { wait } from '@peertube/peertube-core-utils'
import { ffprobePromise } from '@peertube/peertube-ffmpeg'
import { HttpStatusCode, LiveVideoSession, VideoPrivacy, VideoState, VideoStateType } from '@peertube/peertube-models'
import {
  ConfigCommand,
  PeerTubeServer,
  cleanupTests,
  createSingleServer,
  setAccessTokensToServers,
  setDefaultVideoChannel,
  stopFfmpeg,
  waitJobs
} from '@peertube/peertube-server-commands'
import { checkLiveCleanup } from '@tests/shared/live.js'
import { SQLCommand } from '@tests/shared/sql-command.js'
import { expect } from 'chai'
import { readdir } from 'fs/promises'
import { join } from 'path'

describe('Combined replay of a permanent live', function () {
  let server: PeerTubeServer

  async function createLive () {
    const { uuid } = await server.live.create({
      fields: {
        channelId: server.store.channel.id,
        privacy: VideoPrivacy.PUBLIC,
        name: 'combined live',
        saveReplay: true,
        replaySettings: { privacy: VideoPrivacy.PUBLIC },
        permanentLive: true,
        combineReplays: true
      }
    })

    return uuid
  }

  async function streamSession (videoId: string, fixtureName?: string) {
    const ffmpegCommand = await server.live.sendRTMPStreamInVideo({ videoId, fixtureName })
    await server.live.waitUntilPublished({ videoId })
    await wait(5000)

    await stopFfmpeg(ffmpegCommand)
    await server.live.waitUntilWaiting({ videoId })
  }

  async function listSessions (videoId: string) {
    const { data } = await server.live.listSessions({ videoId })

    return data
  }

  async function checkState (videoId: string, state: VideoStateType) {
    expect((await server.videos.getWithToken({ id: videoId })).state.id).to.equal(state)
  }

  async function countReplays () {
    const { data } = await server.videos.list()

    return data.filter(v => !v.isLive).length
  }

  // Total duration of the recordings waiting to be combined
  async function getRecordedSeconds (videoUUID: string, expectedRecordings: number) {
    const replayPath = join(server.servers.buildDirectory('streaming-playlists'), 'hls', videoUUID, 'replay')
    const recordings = await readdir(replayPath)
    expect(recordings).to.have.lengthOf(expectedRecordings)

    let total = 0

    for (const recording of recordings) {
      const probes = await Promise.all(
        (await readdir(join(replayPath, recording))).map(f => ffprobePromise(join(replayPath, recording, f)))
      )

      const start = Math.min(...probes.map(p => Number(p.format.start_time)))
      const end = Math.max(...probes.map(p => Number(p.format.start_time) + Number(p.format.duration)))

      expect(end - start).to.be.above(3)
      total += end - start
    }

    return total
  }

  // Sessions must have the same replay, that doesn't include the time between sessions
  async function checkCombinedReplay (options: {
    sessions: LiveVideoSession[]
    resolutions: number[]
    recordedSeconds: number
  }) {
    const { sessions, resolutions, recordedSeconds } = options

    const replayUUIDs = new Set(sessions.map(s => s.replayVideo?.uuid))
    expect(replayUUIDs.size).to.equal(1)

    for (const session of sessions) {
      expect(session.combineState).to.be.null
    }

    const replay = await server.videos.get({ id: sessions[0].replayVideo.uuid })
    expect(replay.isLive).to.be.false

    const files = replay.streamingPlaylists[0].files
    expect(files.map(f => f.resolution.id)).to.have.members(resolutions)

    expect(replay.duration).to.be.closeTo(recordedSeconds, 1)
  }

  before(async function () {
    this.timeout(120000)

    server = await createSingleServer(1)

    await setAccessTokensToServers([ server ])
    await setDefaultVideoChannel([ server ])

    await server.config.enableMinimumTranscoding()
    await server.config.enableLive({ allowReplay: true, transcoding: false })
    await server.config.updateExistingConfig({ newConfig: { live: { maxUserLives: -1 } } })
  })

  describe('Finishing the live', function () {
    let liveUUID: string

    it('Should not create a replay between sessions', async function () {
      this.timeout(180000)

      liveUUID = await createLive()

      expect((await server.live.get({ videoId: liveUUID })).combineReplays).to.be.true

      await streamSession(liveUUID)
      // Break that must not be in the replay
      await wait(15000)
      await streamSession(liveUUID)
      await waitJobs([ server ])

      const sessions = await listSessions(liveUUID)
      expect(sessions.map(s => s.combineState)).to.deep.equal([ 'waiting', 'waiting' ])
      expect(await countReplays()).to.equal(0)
    })

    it('Should not be able to disable the combined replay with pending recordings', async function () {
      for (const fields of [ { combineReplays: false }, { permanentLive: false }, { saveReplay: false } ]) {
        await server.live.update({ videoId: liveUUID, fields, expectedStatus: HttpStatusCode.CONFLICT_409 })
      }
    })

    it('Should combine recordings, even if the privacy of the live changed', async function () {
      this.timeout(120000)

      const recordedSeconds = await getRecordedSeconds(liveUUID, 2)

      await server.videos.update({ id: liveUUID, attributes: { privacy: VideoPrivacy.PRIVATE } })

      await server.live.finish({ videoId: liveUUID })
      await waitJobs([ server ])

      await checkCombinedReplay({ sessions: await listSessions(liveUUID), resolutions: [ 720 ], recordedSeconds })
      expect(await countReplays()).to.equal(1)

      await checkLiveCleanup({ server, videoUUID: liveUUID, permanent: true })
    })

    it('Should have ended the live', async function () {
      await checkState(liveUUID, VideoState.LIVE_ENDED)
    })

    it('Should not finish the live twice', async function () {
      await server.live.finish({ videoId: liveUUID, expectedStatus: HttpStatusCode.BAD_REQUEST_400 })
    })

    it('Should not be able to stream again in the live', async function () {
      this.timeout(60000)

      await server.live.runAndTestStreamError({ videoId: liveUUID, shouldHaveError: true })
      await waitJobs([ server ])

      await checkState(liveUUID, VideoState.LIVE_ENDED)
      expect(await listSessions(liveUUID)).to.have.lengthOf(2)
      expect(await countReplays()).to.equal(1)
    })

    it('Should not finish a live that is streaming', async function () {
      this.timeout(120000)

      const videoId = await createLive()
      const ffmpegCommand = await server.live.sendRTMPStreamInVideo({ videoId })
      await server.live.waitUntilPublished({ videoId })

      await server.live.finish({ videoId, expectedStatus: HttpStatusCode.CONFLICT_409 })
      await checkState(videoId, VideoState.PUBLISHED)

      await stopFfmpeg(ffmpegCommand)
      await server.live.waitUntilWaiting({ videoId })
    })

    it('Should finish a live while a stream is starting', async function () {
      this.timeout(120000)

      for (const delay of [ 200, 1000, 2000 ]) {
        const videoId = await createLive()
        const ffmpegCommand = await server.live.sendRTMPStreamInVideo({ videoId })
        // Handle the error: the server closes the connection
        ffmpegCommand.on('error', () => {})

        await wait(delay)
        await server.live.finish({ videoId })
        await checkState(videoId, VideoState.LIVE_ENDED)

        // The live must not be published or reopened by the session that was starting
        await wait(10000)
        await checkState(videoId, VideoState.LIVE_ENDED)

        await stopFfmpeg(ffmpegCommand)
      }
    })

    it('Should try again to combine the recordings of a finished live', async function () {
      this.timeout(120000)

      const videoId = await createLive()
      await streamSession(videoId)
      await waitJobs([ server ])

      const recordedSeconds = await getRecordedSeconds(videoId, 1)

      // Same state than a finished live whose job failed
      const sqlCommand = new SQLCommand(server)
      await sqlCommand.setVideoField(videoId, 'state', VideoState.LIVE_ENDED + '')
      await sqlCommand.cleanup()

      await server.live.finish({ videoId })
      await waitJobs([ server ])

      await checkCombinedReplay({ sessions: await listSessions(videoId), resolutions: [ 720 ], recordedSeconds })
      await checkState(videoId, VideoState.LIVE_ENDED)
    })
  })

  describe('With different streams', function () {
    it('Should combine sessions that have different resolutions', async function () {
      this.timeout(240000)

      const liveUUID = await createLive()

      await streamSession(liveUUID, 'video_short.mp4')
      await streamSession(liveUUID, 'video_short_240p.mp4')

      const recordedSeconds = await getRecordedSeconds(liveUUID, 2)

      await server.live.finish({ videoId: liveUUID })
      await waitJobs([ server ])

      await checkCombinedReplay({ sessions: await listSessions(liveUUID), resolutions: [ 720 ], recordedSeconds })
    })
  })

  describe('With live transcoding', function () {
    it('Should combine all the resolutions', async function () {
      this.timeout(240000)

      await server.config.updateExistingConfig({
        newConfig: {
          live: { transcoding: { enabled: true, resolutions: { ...ConfigCommand.getConfigResolutions(false), '240p': true } } }
        }
      })

      const liveUUID = await createLive()

      await streamSession(liveUUID)
      await streamSession(liveUUID)

      const recordedSeconds = await getRecordedSeconds(liveUUID, 2)

      await server.live.finish({ videoId: liveUUID })
      await waitJobs([ server ])

      await checkCombinedReplay({ sessions: await listSessions(liveUUID), resolutions: [ 720, 240, 0 ], recordedSeconds })
    })
  })

  describe('Without finishing the live', function () {
    it('Should remove the recordings with the live', async function () {
      this.timeout(120000)

      const liveUUID = await createLive()
      await streamSession(liveUUID)
      await waitJobs([ server ])

      await server.videos.remove({ id: liveUUID })
      await waitJobs([ server ])
      await wait(1000)

      await checkLiveCleanup({ server, videoUUID: liveUUID, permanent: true, deleted: true })
    })

    let liveUUID: string

    it('Should automatically combine the recordings after a delay', async function () {
      this.timeout(240000)

      liveUUID = await createLive()
      await streamSession(liveUUID)
      await streamSession(liveUUID)
      await waitJobs([ server ])

      expect((await listSessions(liveUUID)).map(s => s.combineState)).to.deep.equal([ 'waiting', 'waiting' ])

      const recordedSeconds = await getRecordedSeconds(liveUUID, 2)

      await server.kill()
      await server.run({}, { env: { PEERTUBE_TEST_CONSTANTS_VIDEO_LIVE_COMBINE_REPLAYS_DELAY: '1000' } })

      await wait(5000)
      await waitJobs([ server ])

      await checkCombinedReplay({ sessions: await listSessions(liveUUID), resolutions: [ 720, 240, 0 ], recordedSeconds })
    })

    it('Should keep the live open, and be able to finish it without recordings', async function () {
      this.timeout(60000)

      await checkState(liveUUID, VideoState.WAITING_FOR_LIVE)

      const total = await countReplays()

      await server.live.finish({ videoId: liveUUID })
      await waitJobs([ server ])

      await checkState(liveUUID, VideoState.LIVE_ENDED)
      expect(await countReplays()).to.equal(total)
    })
  })

  after(async function () {
    await cleanupTests([ server ])
  })
})
