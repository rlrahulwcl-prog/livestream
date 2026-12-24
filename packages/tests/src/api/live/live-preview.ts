/* oxlint-disable @typescript-eslint/no-unused-expressions,@typescript-eslint/require-await */

import { wait } from '@peertube/peertube-core-utils'
import { HttpStatusCode, VideoPrivacy, VideoState } from '@peertube/peertube-models'
import {
  PeerTubeServer,
  cleanupTests,
  createSingleServer,
  setAccessTokensToServers,
  setDefaultVideoChannel,
  stopFfmpeg,
  waitJobs
} from '@peertube/peertube-server-commands'
import { expect } from 'chai'
import { FfmpegCommand } from 'fluent-ffmpeg'
import { pathExists } from 'fs-extra/esm'
import { readdir } from 'fs/promises'
import { join } from 'path'

describe('Preview of a live', function () {
  let server: PeerTubeServer

  async function createLive (options: { permanentLive: boolean, saveReplay?: boolean }) {
    const { permanentLive, saveReplay = false } = options

    const { uuid } = await server.live.create({
      fields: {
        channelId: server.store.channel.id,
        privacy: VideoPrivacy.PUBLIC,
        name: 'live with preview',
        saveReplay,
        replaySettings: saveReplay
          ? { privacy: VideoPrivacy.PUBLIC }
          : undefined,
        permanentLive,
        previewBeforeLive: true
      }
    })

    return uuid
  }

  // Viewers must not be able to know there is a stream
  async function checkHiddenFromViewers (videoId: string) {
    const video = await server.videos.get({ id: videoId })
    expect(video.state.id).to.equal(VideoState.WAITING_FOR_LIVE)
    expect(video.streamingPlaylists).to.have.lengthOf(0)

    const liveDirectory = join(server.servers.buildDirectory('streaming-playlists'), 'hls', videoId)
    expect(await pathExists(liveDirectory)).to.be.false
  }

  async function countPreviewDirectories () {
    const directory = join(server.servers.buildDirectory('tmp'), 'live-previews')
    if (!await pathExists(directory)) return 0

    return (await readdir(directory)).length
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

  describe('Normal live', function () {
    let videoId: string
    let ffmpegCommand: FfmpegCommand

    it('Should not have a preview if the owner is not streaming', async function () {
      videoId = await createLive({ permanentLive: false, saveReplay: true })

      expect(await server.live.getPreview({ videoId })).to.deep.equal({
        permanentLive: false,
        previewBeforeLive: true,
        onAir: false,
        status: 'offline',
        playable: false,
        failed: false
      })

      await server.live.goLive({ videoId, expectedStatus: HttpStatusCode.CONFLICT_409 })
    })

    it('Should only display the stream to the owner', async function () {
      this.timeout(60000)

      ffmpegCommand = await server.live.sendRTMPStreamInVideo({ videoId })
      await server.live.waitUntilPreview({ videoId, status: 'preview', playable: true })

      const master = await server.live.getPreviewFile({ videoUUID: videoId, filename: 'master.m3u8' })
      expect(master).to.contain('0.m3u8')

      const playlist = await server.live.getPreviewFile({ videoUUID: videoId, filename: '0.m3u8' })
      const segment = playlist.split('\n').find(l => l.endsWith('.ts'))
      await server.live.getPreviewFile({ videoUUID: videoId, filename: segment })

      const token = await server.users.generateUserAndToken('viewer')

      for (const filename of [ 'master.m3u8', '0.m3u8', segment ]) {
        await server.live.getPreviewFile({
          videoUUID: videoId,
          filename,
          token: null,
          implicitToken: false,
          expectedStatus: HttpStatusCode.UNAUTHORIZED_401
        } as any)

        await server.live.getPreviewFile({
          videoUUID: videoId,
          filename,
          token,
          expectedStatus: HttpStatusCode.NOT_FOUND_404
        })
      }

      await checkHiddenFromViewers(videoId)
    })

    it('Should not end the live if the stream is stopped during the preview', async function () {
      this.timeout(60000)

      await stopFfmpeg(ffmpegCommand)
      await server.live.waitUntilPreview({ videoId, status: 'offline' })
      await wait(3000)

      await checkHiddenFromViewers(videoId)
      expect(await countPreviewDirectories()).to.equal(0)
      expect((await server.live.listSessions({ videoId })).total).to.equal(0)
    })

    it('Should go live from the current moment, and not include the preview in the replay', async function () {
      this.timeout(180000)

      ffmpegCommand = await server.live.sendRTMPStreamInVideo({ videoId })
      await server.live.waitUntilPreview({ videoId, status: 'preview', playable: true })

      // Long enough to be noticed in the replay
      await wait(20000)

      await server.live.goLive({ videoId })
      const start = Date.now()

      await server.live.waitUntilPublished({ videoId })
      await server.live.waitUntilPreview({ videoId, status: 'live' })
      expect(await countPreviewDirectories()).to.equal(0)

      await server.live.getPreviewFile({ videoUUID: videoId, filename: 'master.m3u8', expectedStatus: HttpStatusCode.NOT_FOUND_404 })
      await server.live.backToPreview({ videoId, expectedStatus: HttpStatusCode.BAD_REQUEST_400 })

      await wait(5000)
      await stopFfmpeg(ffmpegCommand)
      const liveSeconds = (Date.now() - start) / 1000

      await server.live.waitUntilReplacedByReplay({ videoId })
      await waitJobs([ server ])

      const replay = await server.videos.get({ id: videoId })
      expect(replay.isLive).to.be.false
      expect(replay.duration).to.be.above(3)
      // Can start at the key frame that precedes the click
      expect(replay.duration).to.be.below(liveSeconds + 10)
    })
  })

  describe('Permanent live', function () {
    let videoId: string
    let ffmpegCommand: FfmpegCommand

    it('Should go live', async function () {
      this.timeout(120000)

      videoId = await createLive({ permanentLive: true })

      ffmpegCommand = await server.live.sendRTMPStreamInVideo({ videoId })
      await server.live.waitUntilPreview({ videoId, status: 'preview', playable: true })
      await checkHiddenFromViewers(videoId)

      await server.live.goLive({ videoId })
      await server.live.waitUntilPublished({ videoId })
    })

    it('Should go back to preview without interrupting the stream, and go live again', async function () {
      this.timeout(120000)

      await server.live.backToPreview({ videoId })
      await server.live.waitUntilPreview({ videoId, status: 'preview', playable: true })

      expect((await server.live.getPreview({ videoId })).onAir).to.be.false
      expect((await server.videos.get({ id: videoId })).state.id).to.equal(VideoState.WAITING_FOR_LIVE)

      await server.live.goLive({ videoId })
      await server.live.waitUntilPublished({ videoId })

      const { data } = await server.live.listSessions({ videoId })
      expect(data).to.have.lengthOf(2)
    })

    it('Should be directly visible when the stream comes back after an interruption', async function () {
      this.timeout(120000)

      await stopFfmpeg(ffmpegCommand)
      await server.live.waitUntilWaiting({ videoId })
      expect((await server.live.getPreview({ videoId })).onAir).to.be.true

      ffmpegCommand = await server.live.sendRTMPStreamInVideo({ videoId })
      await server.live.waitUntilPublished({ videoId })

      await stopFfmpeg(ffmpegCommand)
      await server.live.waitUntilWaiting({ videoId })
    })

    it('Should go back to preview while not streaming', async function () {
      this.timeout(120000)

      await server.live.backToPreview({ videoId })

      ffmpegCommand = await server.live.sendRTMPStreamInVideo({ videoId })
      await server.live.waitUntilPreview({ videoId, status: 'preview', playable: true })
      expect((await server.videos.get({ id: videoId })).state.id).to.equal(VideoState.WAITING_FOR_LIVE)
    })

    it('Should stop the preview when the live is deleted', async function () {
      this.timeout(60000)

      // The server closes the connection
      ffmpegCommand.on('error', () => {})

      await server.videos.remove({ id: videoId })
      await wait(5000)

      expect(await countPreviewDirectories()).to.equal(0)
    })
  })

  after(async function () {
    await cleanupTests([ server ])
  })
})
