import { ChangeDetectionStrategy, Component, inject, input, OnDestroy, OnInit, output } from '@angular/core'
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

  readonly ended = input.required<boolean>()

  readonly finished = output()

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

  // A live that never streamed can just be deleted
  canFinish () {
    return !this.ended() && this.sessions.length !== 0
  }

  isProcessing () {
    return this.sessions.some(s => s.combineState === 'processing')
  }

  isStreaming () {
    return this.sessions.length !== 0 && !this.sessions[0].endDate
  }

  async finishLive () {
    const res = await this.confirmService.confirm(
      // eslint-disable-next-line max-len
      $localize`The live will end permanently: you will not be able to stream in it again and its stream key will stop working. If you are only taking a break, do not finish the live.`,
      $localize`Finish live`
    )
    if (res === false) return

    this.sendFinish()
  }

  // The live is finished but its video could not be created
  retryVideoCreation () {
    this.sendFinish()
  }

  private sendFinish () {
    const hasRecordings = this.countWaiting() !== 0

    this.finishing = true

    this.liveVideoService.finishLive(this.liveId)
      .subscribe({
        next: () => {
          this.finishing = false

          this.notifier.success(
            hasRecordings
              ? $localize`Live finished: your video is being created.`
              : $localize`Live finished.`
          )

          this.loadSessions()

          if (!this.ended()) this.finished.emit()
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
