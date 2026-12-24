import { ChangeDetectionStrategy, Component, ElementRef, inject, input, OnDestroy, OnInit, signal, viewChild, effect } from '@angular/core'
import { AuthService, ConfirmService, Notifier } from '@app/core'
import { HttpStatusCode, LiveVideoPreview } from '@peertube/peertube-models'
import { logger } from '@root-helpers/logger'
import type Hls from 'hls.js'
import { catchError, EMPTY, exhaustMap, Observable, Subject, Subscription, merge, timer } from 'rxjs'
import { LiveVideoService } from './live-video.service'

// Lets the owner of a live check their stream before making it visible by viewers
@Component({
  selector: 'my-live-preview',
  templateUrl: './live-preview.component.html',
  styleUrls: [ './live-preview.component.scss' ],
  changeDetection: ChangeDetectionStrategy.Eager,
  providers: [ LiveVideoService ]
})
export class LivePreviewComponent implements OnInit, OnDestroy {
  private static readonly REFRESH_INTERVAL = 3000
  private static readonly PLAYER_RETRY_DELAY = 2000

  private liveVideoService = inject(LiveVideoService)
  private authService = inject(AuthService)
  private confirmService = inject(ConfirmService)
  private notifier = inject(Notifier)

  readonly videoUUID = input.required<string>()

  readonly info = signal<LiveVideoPreview>(undefined)
  readonly videoElement = viewChild<ElementRef<HTMLVideoElement>>('videoElement')

  sending = false

  private readonly refresh$ = new Subject<void>()
  private refreshSub: Subscription

  private hls: Hls
  private hlsElement: HTMLVideoElement
  private hlsRetryTimeout: ReturnType<typeof setTimeout>

  constructor () {
    effect(() => {
      const info = this.info()
      const element = this.videoElement()?.nativeElement

      if (info?.status === 'preview' && info.playable && element) {
        this.startPlayer(element)
          .catch(err => logger.error('Cannot play live preview', err))
      } else {
        this.stopPlayer()
      }
    })
  }

  ngOnInit () {
    this.refreshSub = merge(timer(0, LivePreviewComponent.REFRESH_INTERVAL), this.refresh$)
      .pipe(exhaustMap(() => {
        return this.liveVideoService.getPreview(this.videoUUID())
          .pipe(catchError(err => {
            // Not the owner of the live, or the live has been deleted or replaced by its replay
            if (err.status === HttpStatusCode.FORBIDDEN_403 || err.status === HttpStatusCode.NOT_FOUND_404) {
              this.info.set(undefined)
              this.refreshSub?.unsubscribe()
            }

            // Otherwise it can be a network issue: retry later
            return EMPTY
          }))
      }))
      .subscribe(info => this.info.set(info))
  }

  ngOnDestroy () {
    this.refreshSub?.unsubscribe()
    this.stopPlayer()
  }

  isDisplayed () {
    const info = this.info()
    if (!info) return false

    // The option can be disabled during a preview
    return info.previewBeforeLive || info.status === 'preview'
  }

  // Interrupting a normal live ends it
  canGoBackToPreview () {
    const { permanentLive, previewBeforeLive, onAir, status } = this.info()

    return permanentLive && previewBeforeLive && onAir && status !== 'going-live'
  }

  goLive () {
    this.send(this.liveVideoService.goLiveFromPreview(this.videoUUID()), $localize`You are going live.`)
  }

  async backToPreview () {
    if (this.info().status === 'live') {
      const res = await this.confirmService.confirm(
        $localize`Viewers will not see your stream anymore, until you go live again.`,
        $localize`Back to preview`
      )
      if (res === false) return
    }

    this.send(this.liveVideoService.backToPreview(this.videoUUID()), $localize`Your stream is not visible by viewers anymore.`)
  }

  private send (request: Observable<unknown>, successMessage: string) {
    if (this.sending) return
    this.sending = true

    request.subscribe({
      next: () => {
        this.sending = false
        this.notifier.success(successMessage)
        this.refresh$.next()
      },

      error: err => {
        this.sending = false
        this.notifier.handleError(err)
        this.refresh$.next()
      }
    })
  }

  // ---------------------------------------------------------------------------

  private async startPlayer (element: HTMLVideoElement) {
    if (this.hlsElement === element) return

    this.stopPlayer()
    this.hlsElement = element

    const { default: HlsClass } = await import('hls.js')

    // Stopped or replaced while we were loading the library
    if (this.hlsElement !== element) return

    const hls = new HlsClass({
      liveSyncDurationCount: 2,

      // The preview is only served to the owner of the live
      xhrSetup: xhr => xhr.setRequestHeader('Authorization', this.authService.getRequestHeaderValue())
    })
    this.hls = hls

    hls.on(HlsClass.Events.ERROR, (_event, data) => {
      if (!data.fatal) return

      logger.info('Restarting live preview player after error ' + data.details)

      // The stream was interrupted for example. The timeout is cleared when the player is stopped
      clearTimeout(this.hlsRetryTimeout)
      this.hlsRetryTimeout = setTimeout(() => {
        this.stopPlayer()

        if (this.info()?.playable) {
          this.startPlayer(element)
            .catch(err => logger.error('Cannot play live preview', err))
        }
      }, LivePreviewComponent.PLAYER_RETRY_DELAY)
    })

    hls.loadSource(this.liveVideoService.getPreviewPlaylistUrl(this.videoUUID()))
    hls.attachMedia(element)

    // Angular doesn't set the DOM property, that is needed to be able to autoplay
    element.muted = true
  }

  private stopPlayer () {
    clearTimeout(this.hlsRetryTimeout)

    this.hls?.destroy()
    this.hls = undefined
    this.hlsElement = undefined
  }
}
