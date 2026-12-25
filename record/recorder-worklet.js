// Hands raw mic samples back to the page, with the frame each block started on.
class KdRecorder extends AudioWorkletProcessor {
  constructor() {
    super();
    this.on = false;
    this.port.onmessage = ({ data }) => { this.on = data === 'start'; if (data === 'stop') this.port.postMessage({ done: true }); };
  }

  process(inputs) {
    const input = inputs[0] && inputs[0][0];
    if (this.on && input) this.port.postMessage({ frame: currentFrame, samples: input.slice() });
    return true;
  }
}
registerProcessor('kd-recorder', KdRecorder);
