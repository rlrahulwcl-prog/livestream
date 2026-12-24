import { FFmpegCommandWrapper, FFmpegCommandWrapperOptions } from './ffmpeg-command-wrapper.js'

/**
 * Prepare the recordings of live sessions (MPEG-TS files) so they can be appended to each other
 *
 * Audio and video of a session can be in separate files that share the same clock, so timestamps are always kept and shifted
 */
export class FFmpegReplay {
  private readonly commandWrapper: FFmpegCommandWrapper

  constructor (options: FFmpegCommandWrapperOptions) {
    this.commandWrapper = new FFmpegCommandWrapper(options)
  }

  // Shift the timestamps without re-encoding
  async shift (options: {
    inputPath: string
    outputPath: string
    offsetSeconds: number
  }) {
    const { inputPath, outputPath, offsetSeconds } = options

    this.commandWrapper.buildCommand(inputPath)
      .outputOptions([ '-map 0:v?', '-map 0:a?', '-c copy' ])

    await this.runTSCommand({ outputPath, offsetSeconds })
  }

  // Re-encode the session, so recordings that have different resolutions, codecs etc. can be appended
  async normalize (options: {
    videoPath: string | undefined
    audioPath: string | undefined
    outputPath: string

    // Clock of the inputs
    startSeconds: number
    durationSeconds: number

    offsetSeconds: number

    width: number
    height: number
    fps: number
  }) {
    const { videoPath, audioPath, outputPath, startSeconds, durationSeconds, offsetSeconds, width, height, fps } = options

    if (!videoPath && !audioPath) throw new Error('Cannot normalize a recording without audio and video')

    const inputPaths = Array.from(new Set([ videoPath, audioPath ].filter(p => !!p)))
    const command = this.commandWrapper.buildCommand(inputPaths)

    let nextInput = inputPaths.length

    // The session doesn't have this stream: generate a black video/silent audio with the same clock and duration
    const addGeneratedInput = (source: string) => {
      command.input(source)
        // Don't use inputFormat(): fluent-ffmpeg doesn't detect lavfi with recent ffmpeg versions
        .inputOptions([ '-f lavfi', `-t ${durationSeconds}` ])

      return nextInput++
    }

    const videoFilter = videoPath
      ? `[${inputPaths.indexOf(videoPath)}:v:0]` +
        `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${fps}`
      : `[${addGeneratedInput(`color=c=black:s=${width}x${height}:r=${fps}`)}:v:0]setpts=PTS+${startSeconds}/TB`

    const audioFilter = audioPath
      ? `[${inputPaths.indexOf(audioPath)}:a:0]aresample=48000`
      : `[${addGeneratedInput('anullsrc=r=48000:cl=stereo')}:a:0]asetpts=PTS+${startSeconds}/TB`

    command.complexFilter([ `${videoFilter}[v]`, `${audioFilter}[a]` ])
      .outputOptions([
        '-map [v]',
        '-map [a]',
        '-c:v libx264',
        '-preset veryfast',
        '-crf 21',
        '-pix_fmt yuv420p',
        `-g ${fps * 2}`,
        '-c:a aac',
        '-b:a 192k',
        '-ac 2'
      ])

    await this.runTSCommand({ outputPath, offsetSeconds })
  }

  private async runTSCommand (options: {
    outputPath: string
    offsetSeconds: number
  }) {
    const { outputPath, offsetSeconds } = options

    this.commandWrapper.getCommand()
      .outputOptions([
        '-copyts',
        `-output_ts_offset ${offsetSeconds.toFixed(6)}`,
        '-muxdelay 0',
        '-muxpreload 0',
        '-f mpegts'
      ])
      .output(outputPath)

    await this.commandWrapper.runCommand()
  }
}
