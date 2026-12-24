import { ChangeDetectionStrategy, Component, inject, input, OnDestroy, OnInit } from '@angular/core'
import { ConfirmService, Notifier, PeerTubeSocket } from '@app/core'
import { AlertComponent } from '@app/shared/shared-main/common/alert.component'
import { Video } from '@app/shared/shared-main/video/video.model'
import { LiveVideoSession } from '@peertube/peertube-models'
import { filter, Subscription } from 'rxjs'
import { LiveVideoService } from '../../../shared/shared-video-live/live-video.service'

@Component({
  selector: 'my-live-combined-replay',
  templateUrl: './live-combined-replay.component.html',
  imports: [ AlertComponent ],
  changeDetection: ChangeDetectionStrategy.Eager,
  providers: [ LiveVideoService ]
})
export class LiveCombinedReplayComponent implements OnInit, OnDestroy {
  private liveVideoService = inject(LiveVideoService)
  private confirmService = inject(ConfirmService)
  private notifier = inject(Notifier)
  private peertubeSocket = inject(PeerTubeSocket)

  readonly video = input.required<Pick<Video, 'id' | 'name'>>()

  finishing = false

  // Most recent first
  private sessions: LiveVideoSession[] = []
  private liveId: number
  private socketSub: Subscription

  ngOnInit () {
    this.liveId = this.video().id
    this.loadSessions()

    // The page can stay open during the event: refresh sessions when the stream starts or stops
    this.socketSub = this.peertubeSocket.getLiveVideosObservable()
      .pipe(filter(({ type }) => type === 'state-change'))
      .subscribe(() => this.loadSessions())

    this.peertubeSocket.subscribeToLiveVideosSocket(this.liveId)
      .catch(err => this.notifier.handleError(err))
  }

  ngOnDestroy () {
    this.socketSub?.unsubscribe()
    this.peertubeSocket.unsubscribeLiveVideos(this.liveId)
  }

  countWaiting () {
    return this.sessions.filter(s => s.combineState === 'waiting').length
  }

  isProcessing () {
    return this.sessions.some(s => s.combineState === 'processing')
  }

  isStreaming () {
    return this.sessions.length !== 0 && !this.sessions[0].endDate
  }

  async finishLive () {
    const res = await this.confirmService.confirm(
      $localize`Your recordings will be published as a single video. If you stream again in this live, it will be part of another video.`,
      $localize`Finish live`
    )
    if (res === false) return

    this.finishing = true

    this.liveVideoService.finishLive(this.liveId)
      .subscribe({
        next: () => {
          this.finishing = false
          this.notifier.success($localize`Live finished: your video is being created.`)

          this.loadSessions()
        },

        error: err => {
          this.finishing = false
          this.notifier.handleError(err)
        }
      })
  }

  private loadSessions () {
    this.liveVideoService.listSessions(this.liveId)
      .subscribe({
        next: ({ data }) => this.sessions = data,
        error: err => this.notifier.handleError(err)
      })
  }
}
