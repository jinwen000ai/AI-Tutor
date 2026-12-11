/**
 * Turns the headset microphone into 16 kHz, 16-bit mono chunks for the
 * workstation. Runs only while push-to-talk is held: the page connects the
 * microphone to this node when the user presses and disconnects it on
 * release. Each output sample averages the input samples of its period,
 * a small low-pass before the rate drops.
 */
const TARGET_RATE = 16000;
const CHUNK = 320; // 20 ms

class Decimator {
  constructor(inputRate, outputRate = TARGET_RATE, chunk = CHUNK) {
    if (!(inputRate >= outputRate)) throw new RangeError('microphone rate below 16 kHz');
    this.step = inputRate / outputRate;
    this.chunk = chunk;
    this.boundary = this.step;
    this.position = 0;
    this.sum = 0;
    this.count = 0;
    this.out = new Int16Array(chunk);
    this.filled = 0;
  }

  /** Feeds input samples; returns the completed chunks (Int16Array each). */
  push(samples) {
    const done = [];
    for (let i = 0; i < samples.length; i += 1) {
      this.sum += samples[i];
      this.count += 1;
      this.position += 1;
      if (this.position >= this.boundary) {
        this.emit(this.sum / this.count, done);
        this.sum = 0;
        this.count = 0;
        this.boundary += this.step;
      }
    }
    // Keep the counters small on long sessions without drifting.
    if (this.position > 1e9) {
      this.position -= 1e9;
      this.boundary -= 1e9;
    }
    return done;
  }

  emit(value, done) {
    const clamped = Math.max(-1, Math.min(1, value));
    this.out[this.filled] = Math.round(clamped < 0 ? clamped * 32768 : clamped * 32767);
    this.filled += 1;
    if (this.filled === this.chunk) {
      done.push(this.out);
      this.out = new Int16Array(this.chunk);
      this.filled = 0;
    }
  }

  /** The partial chunk, if any; the decimator starts over afterwards. */
  flush() {
    const rest = this.out.slice(0, this.filled);
    this.out = new Int16Array(this.chunk);
    this.filled = 0;
    return rest;
  }
}

if (typeof AudioWorkletProcessor === 'function' && typeof registerProcessor === 'function') {
  class MicProcessor extends AudioWorkletProcessor {
    constructor() {
      super();
      // `sampleRate` is the context's rate in the worklet scope.
      this.decimator = new Decimator(sampleRate);
      this.port.onmessage = (event) => {
        if (event.data === 'flush') {
          const rest = this.decimator.flush();
          this.port.postMessage({ flushed: true, samples: rest }, [rest.buffer]);
        }
      };
    }

    process(inputs) {
      const channel = inputs[0] && inputs[0][0];
      if (channel) {
        for (const chunk of this.decimator.push(channel)) {
          this.port.postMessage({ samples: chunk }, [chunk.buffer]);
        }
      }
      return true;
    }
  }
  registerProcessor('ai-tutor-headset-mic', MicProcessor);
}

export { Decimator, TARGET_RATE, CHUNK };
