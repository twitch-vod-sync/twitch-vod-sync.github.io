function enumValue(name) { return Object.freeze({name: name, toString: () => name}) }

// Player types
const TWITCH  = enumValue('TWITCH')
const YOUTUBE = enumValue('YOUTUBE')
const MOCK    = enumValue('MOCK')

// Player states
const LOADING       = enumValue('LOADING')
const READY         = enumValue('READY')
const SEEKING_PLAY  = enumValue('SEEKING_PLAY')
const PLAYING       = enumValue('PLAYING')
const SEEKING_PAUSE = enumValue('SEEKING_PAUSE')
const PAUSED        = enumValue('PAUSED')
const SEEKING_START = enumValue('SEEKING_START')
const BEFORE_START  = enumValue('BEFORE_START')
const RESTARTING    = enumValue('RESTARTING')
const SEEKING_END   = enumValue('SEEKING_END')
const AFTER_END     = enumValue('AFTER_END')
const ASYNC         = enumValue('ASYNC')

// If you seek (manually or automatically) to a timestamp within the last 10 seconds, twitch ends the video and starts auto-playing the next one.
// When a video ends, I want to leave it paused somewhere near the end screen -- so this value represents a safe point to seek to which avoids autoplay.
const VIDEO_END_BUFFER = 15000

const QUALITY_TABLE = new Map(Object.entries({
  // Twitch qualities
  '1080p60': [1080, 60],
  '1080p30': [1080, 30],
  '720p60':  [720, 60],
  '720p30':  [720, 30],
  '720p':    [720, 30],
  '480p30':  [480, 30],
  '360p30':  [360, 30],
  '160p30':  [160, 30],
  // Youtube qualities
  'hd2160':  [2160, 60],
  'hd1440':  [1440, 60],
  'hd1080':  [1080, 60],
  'hd720':   [720, 60],
  'large':   [480, 30],
  'medium':  [360, 30],
  'small':   [240, 30],
  'tiny':    [160, 30],
}))

window.newPlayer = function(divId, videos, playerType) {
  if (videos == null || videos.length === 0) throw new Exception('Invalid videos: ' + videos.toString())
  var videoDetails = videos[0] // TODO: Support multiple videos here?

  if (playerType === TWITCH)  return new TwitchPlayer(divId, videoDetails)
  if (playerType === MOCK)    return new MockPlayer(divId, videoDetails)
  throw new Exception('Unknown player type: ' + playerType.toString())
}

class Player {
  constructor(divId, videoDetails) {
    this.state = LOADING

    this.channel = videoDetails.channel
    this._startTime = videoDetails.startTime
    this._endTime = videoDetails.endTime
    this.videoId = videoDetails.id
    this.offset = 0
    this.id = divId
    this.nextVideoDetails = null
  }

  get startTime() { return this._startTime + this.offset }
  get endTime() { return this._endTime + this.offset }

  seekToEnd() { this.seekTo(this.endTime) }
}

class TwitchPlayer extends Player {
  constructor(divId, videoDetails) {
    super(divId, videoDetails)

    var options = {
      width: '100%',
      height: '100%',
      video: videoDetails.id,
      autoplay: false,
      muted: true,
    }
    this._player = new Twitch.Player(divId, options)
    this._lastSeek = null
    this._player.addEventListener('ready', () => this.onPlayerReady())
  }

  onPlayerReady() {
    // Only hook events once the player has loaded, so we don't have to worry about events in the LOADING state.
    this._player.addEventListener('seek', (eventData) => {
      // Twitch sends a seek event after the video is ready, to jump to your 'last watched' timestamp.
      if (this.state === LOADING) {
        var initialTimestamp = this.startTime + Math.floor(eventData.position * 1000)
        console.log(this.id, 'got initial twitch seek to', initialTimestamp, 'calling onready')
        // Call back into index.js, passing the player object and initial seek from twitch
        this.onready(this, initialTimestamp)
        return
      }
      
      // Twitch seems to (somewhat randomly) send seeks to 0.01.
      // Sometimes this is indicative of the initial load (above),
      // or indicative of an embed reload (i.e. we're SEEKING_START)
      // but it's also sometimes just randomly happening.
      if (eventData.position == 0.01 && this.state !== SEEKING_START) {
        console.log(this.id, 'ignoring spurious twitch seek to 0.01')
        return
      }

      var seekMillis = Math.floor(eventData.position * 1000)
      this._lastSeek = {position: eventData.position, currentTime: this._player.getCurrentTime()}
      this.eventSink('seek', seekMillis)
    })
    this._player.addEventListener('play',  () => {
      // Twitch loads the "true" video duration once it starts playing. We use that to update our end time,
      // since there's a chance that the video is a live VOD, and its duration doesn't match what the API returned.
      var durationMillis = Math.floor(this._player.getDuration() * 1000)
      console.log(this.id, 'updated end time from', this._endTime, 'to', this._startTime + durationMillis)
      this._endTime = this._startTime + durationMillis
      this.eventSink('play')
    })
    this._player.addEventListener('pause', () => {
      // Twitch has started sending 'paused' instead of 'ended' some times.
      if (this.getCurrentTimestamp() > this.endTime) this.eventSink('ended')
      else this.eventSink('pause')
    })
    this._player.addEventListener('ended', () => this.eventSink('ended'))

    // I did not end up using the 'playing' event -- for the most part, twitch pauses videos when the buffer runs out,
    // which is a sufficient signal to sync up the videos again (although they don't start playing automatically again).
    this._player.addEventListener('playing', () => this.eventSink('test_playing'))
  }

  getVolume() { return this._player.getMuted() ? 0 : this._player.getVolume() }
  setVolume(volume) { this._player.setVolume(volume) }

  getCurrentTimestamp() {
    var currentTime = this._player.getCurrentTime()
    if (this._lastSeek != null) {
      // After some paused seeks, Twitch keeps reporting the pre-seek time until playback starts.
      // It also sometimes reports the time as 0.01.
      if (currentTime === this._lastSeek.currentTime || currentTime == 0.01) currentTime = this._lastSeek.position
    }
    var durationMillis = Math.floor(currentTime * 1000)
    return this._startTime + this.offset + durationMillis
  }

  getQualities() {
    var qualities = new Set()
    for (var quality of this._player.getQualities()) {
      if (!QUALITY_TABLE.has(quality.group)) continue
      qualities.add(quality.group)
    }

    return qualities
  }

  setQuality(qualityName) {
    for (var quality of this._player.getQualities()) {
      if (!QUALITY_TABLE.has(quality.group)) continue
      if (quality.group == qualityName) {
        this._player.setQuality(quality.group)
        break
      }
    }
  }

  play() { this._player.play() }
  pause() { this._player.pause() }
  seekTo(timestamp, targetState) {
    // If there is a seek pending FROM US, ignore all 'seekTo' instructions, since they're almost certainly noise.
    if (pendingSeekTimestamp > 0 && pendingSeekSource == this.id) return

    if (timestamp < this.startTime) {
      var durationSeconds = 0.001 // I think seek(0) does something wrong, so.
      console.log('Attempted to seek', this.id, 'before the startTime, seeking start instead', timestamp, this.startTime, durationSeconds)
      this.state = SEEKING_START
      this._player.pause()
      this._player.seek(durationSeconds)
    // If we try to seek past the end time (and the end time is known), instead pause the video near the end.
    } else if (this._endTime != null && timestamp >= this.endTime - VIDEO_END_BUFFER) {
      var durationSeconds = (this.endTime - this.startTime - VIDEO_END_BUFFER) / 1000.0
      console.log('Attempted to seek', this.id, 'after the endTime, seeking (end - 15) instead', timestamp, this.endTime, durationSeconds)
      this.state = SEEKING_END
      this._player.pause()
      this._player.seek(durationSeconds)
    } else {
      var durationSeconds = (timestamp - this.startTime) / 1000.0
      if (durationSeconds === 0) durationSeconds = 0.001 // I think seek(0) does something wrong, so.
      console.log('Seeking', this.id, 'to timestamp', timestamp, 'aka', durationSeconds, 'and target state', targetState)

      if (targetState === PAUSED) {
        // We don't want to pause videos which are already paused. It can cause weird behaviors if a seek is interspersed.
        if (this.state !== PAUSED && this.state !== READY) this._player.pause()
        this._player.seek(durationSeconds)
        this.state = SEEKING_PAUSE
      } else if (targetState === PLAYING) {
        this._player.seek(durationSeconds)
        // We don't want to play videos which are already playing. It can cause weird behaviors if a seek is interspersed.
        if (this.state !== PLAYING) this._player.play()
        this.state = SEEKING_PLAY
      }
    }
  }

  eventSink(event, seekMillis) {
    console.log(this.id, 'received event', event, 'while in state', this.state, seekMillis)

    if (event == 'seek') {
      switch (this.state) {
        // These states are expected to have a seek event based on automated seeking actions,
        // so we assume that any 'seek' event corresponds to that action.
        case SEEKING_PLAY:
          this.state = PLAYING
          break
        case SEEKING_PAUSE:
          this.state = PAUSED
          break
        case SEEKING_START:
          this.state = BEFORE_START
          break
        case SEEKING_END:
          this.state = AFTER_END
          break

        case ASYNC: // If the videos are async'd and the user seeks, update the video's offset to match the seek.
          console.log('User has manually seeked', this.id, 'while in async mode')
          var timestamp = this.startTime + seekMillis
          this.offset += (ASYNC_ALIGN - timestamp)
          break

        // All other states indicate the user manually seeking the video.
        case PLAYING:
        case PAUSED:
        case BEFORE_START: // If we're waiting to start it's kinda like we're paused at 0.
        case AFTER_END: // If we're waiting at the end it's kinda like we're paused at 100.
          if (document.activeElement.parentElement.id != this.id) {
            console.log('Active element is', document.activeElement.parentElement.id, 'so we are ignoring the seek event to', this.id)
            return
          }

          var timestamp = this.startTime + seekMillis
          if (this.state == AFTER_END && timestamp >= this.endTime - VIDEO_END_BUFFER) {
            console.log('Ignoring assumed right-arrow seek while in AFTER_END state')
            break
          } else if (this.state == BEFORE_START && timestamp <= this.startTime + VIDEO_END_BUFFER) {
            console.log('Ignoring assumed right-arrow seek while in BEFORE_START state')
            break
          }

          console.log('User has manually seeked', this.id, 'to', timestamp, 'seeking all other players')
          pendingSeekTimestamp = timestamp
          pendingSeekSource = this.id
          this.state = this.state === PLAYING ? PLAYING : PAUSED
          seekPlayersTo(timestamp, (this.state === PLAYING ? PLAYING : PAUSED))
          break

        case RESTARTING: // This is the only state (other than LOADING) where the player isn't really loaded. Ignore seeks here.
        case READY: // If the user has previously watched one of these videos, we'll get a seek event after it's loaded. Ignore it; we'll align the videos later.
          break
      }
    } else if (event == 'play') {
      switch (this.state) {
        case PAUSED: // If the user manually starts a fully paused video, sync all other videos to it.
        case READY: // A manual play on a 'ready' video (before other players have loaded)
        case BEFORE_START: // If the user attempts to play a video that's waiting at the start, just sync everyone to this.
          console.log('User has manually started', this.id, 'starting all players')
          if (pendingSeekTimestamp == 0) {
            var timestamp = this.getCurrentTimestamp()
            pendingSeekTimestamp = timestamp
            pendingSeekSource = this.id
          }
          this.state = PLAYING
          seekPlayersTo(pendingSeekTimestamp, PLAYING)
          break

        case SEEKING_PAUSE: // However, if the video is currently seeking, we use the last seek target instead.
          console.log('User has manually started', this.id, 'while it was seeking_paused, re-seeking with PLAYING')
          pendingSeekSource = this.id
          this.state = PLAYING
          seekPlayersTo(pendingSeekTimestamp, PLAYING)
          break

        case RESTARTING: // We want ended videos to sit somewhere near the end mark, for clarity.
          console.log('Finished restarting the video after it ended, seeking to a safe end point and pausing')
          this.seekToEnd()
          break

        case SEEKING_PLAY: // Already in the correct state. Take no action and don't worry too much about it.
        case PLAYING:      // Already in the correct state. Take no action and don't worry too much about it.
        case SEEKING_START: // Hopefully the user doesn't try to play the video while we're seeking for one of these two actions.
        case SEEKING_END:   // I'm not sure there's much we can safely do here, though -- just hope the user knows what they're doing.
        case AFTER_END: // We'd really prefer that the user *didn't* try to interact with players sitting in the AFTER_END state.
                        // However, if they do, the safest thing is actually to just let it happen, and wait for the player to naturally play out.
                        // It will hit the end, trigger 'ended', and restart back to here.
        case ASYNC: // No action needed. The user is likely resuming the video so they can watch and sync it up.
          console.log('Ignoring unexpected play event for', this.id, 'was in state', this.state)
          break
      }
    } else if (event == 'pause') {
      switch (this.state) {
        case SEEKING_PLAY:
        case PLAYING:
          console.log('User has manually paused', this.id, 'while it was playing, pausing all other players')
          // When the user clicks outside of the player's buffer, twitch issues 'pause', 'seek', and then 'play' events.
          // Unfortunately, the first of these events (pause) looks identical to the user just pausing the player.
          // Therefore, we just pause all videos on the first 'pause' event, which will cause Twitch to only issue a 'seek' and not a 'play'.
          // This results in all videos doing a SEEKING_PAUSE, which is fairly close to the user's intent anyways.
          for (var player of players.values()) {
            if (player.state === SEEKING_PLAY) player.state = SEEKING_PAUSE
            if (player.state === PLAYING)      player.state = PAUSED // We change the state to PAUSED before pausing so that it's clear it's not a manual pause.
            if (player.id != this.id)          player.pause() // Note: We don't want to pause the current player, since it might be waiting for a seek event.
          }
          break

        case ASYNC: // Either the automatic pause at the start of asyncing, or the user manually paused the video to align it.
          var pausedTimestamp = this.getCurrentTimestamp()
          this.offset += (ASYNC_ALIGN - pausedTimestamp)
          break

        case SEEKING_PAUSE: // Already in the correct state. Take no action and don't worry too much about it.
        case PAUSED:        // Already in the correct state. Take no action and don't worry too much about it.
        case READY:         // The remaining states here are all states where the video isn't actively playing.
        case SEEKING_START: // If we do get a pause event in one of these states, the safest thing we can do is to ignore it,
        case RESTARTING:    // and hope that the state graph doesn't get too confused by the video being paused in a location
        case SEEKING_END:   // which doesn't quite match what we were expecting.
        case BEFORE_START:  // These last two states are less worrying because they're semi-persistent,
        case AFTER_END:     // i.e. we'll only transition out of them for 'seek' events.
          console.log('Ignoring unexpected pause event for', this.id, 'was in state', this.state)
          break
      }
    } else if (event == 'ended') {
      switch (this.state) {
        case PLAYING:       // This is the most likely state: letting a video play out until its natural end.
        case READY:         // All other states are possible by seeking, if the user clicks at the end of the timeline.
        case SEEKING_PLAY:  // There's nothing malicious happening here -- it's just a case of the user taking an action
        case SEEKING_PAUSE: // while we were busy with something else.
        case PAUSED:        // For safety, we also trigger a restart here (although it likely wasn't what the user intended),
        case SEEKING_START: // since Twitch will start autoplaying the next video ~15 seconds after this event.
        case BEFORE_START:  // Furthermore, we won't get a clear notification that a new video has loaded,
        case RESTARTING:    // which means our video's start and end times would be wrong for future sync actions.
        case SEEKING_END:
        case AFTER_END:
          if (this.nextVideoDetails == null || this.nextVideoDetails.id == 0) {
            // Once a video as ended, 'play' is the only way to interact with it automatically.
            // To bring it back into an interactable state, we play() the video and wait for it to restart from the beginning.
            console.log(this.id, 'reached the end of the timeline, restarting to avoid autoplay')
            this.state = RESTARTING
            this.play() // This play command will trigger a seek to the beginning first, then a play.
            break
          } else {
            // In some cases, we already have the next video queued up, and want to load that up to play instead of going through the restart loop.
            console.log(this.id, 'reached the end of the timeline with another video queued, starting', this.nextVideoDetails.id)
            this.state = LOADING
            // We need to return control to the main loop for Twitch to unload properly.
            this._startTime = this.nextVideoDetails.startTime
            this._endTime = this.nextVideoDetails.endTime
            this.videoId = this.nextVideoDetails.id
            this._player.setVideo(this.nextVideoDetails.id)
            this.nextVideoDetails = null
            this._lastSeek = null
            // Twitch does not call our onPlayerReady callback, but we will get an initial seek event.
            // Since we've switched to the loading state, this will fire our onReady callback appropriately.
            break
          }

        case ASYNC: // If this happens while asyncing, just restart the player (but don't change state). The user is responsible here anyways.
          this.play()
          break
      }
    }

    console.log(this.id, 'handled event', event, 'and is now in state', this.state)

    // *After* we transition the video's state, check to see if this completes a pending seek event.
    if (pendingSeekTimestamp > 0) {
      var anyPlayerStillSeeking = false
      for (var player of players.values()) {
        if ([SEEKING_PLAY, SEEKING_PAUSE, SEEKING_START, SEEKING_END].includes(player.state)) anyPlayerStillSeeking = true
      }

      if (!anyPlayerStillSeeking) {
        console.log(this.id, 'was last to finish seeking to', pendingSeekTimestamp, 'setting pendingSeekTimestamp to 0')
        clearTimeout(pendingSeekTimeout)
        // Defer the completion by 100ms in case the seek finishes before a 'play' event arrives.
        setTimeout(() => {
          pendingSeekTimestamp = 0
          pendingSeekSource = null
        }, 100)
      }
    }
  }
}

class MockPlayer extends Player {
  constructor(divId, videoDetails) {
    super(divId, videoDetails)
    
    // Create a mock iframe (so we can focus correctly)
    document.getElementById(divId).appendChild(document.createElement('iframe'))
    
    this.currentTimestamp = videoDetails['initial'] || 0

    // Mock players are ready after exactly 1 second
    setTimeout(() => this.onready(this, this.currentTimestamp), 1000)
  }
  
  getCurrentTimestamp() { return this.currentTimestamp }
  
  seekTo(timestamp, targetState) {
    this.currentTimestamp = timestamp
    this.state = targetState
  }
}
