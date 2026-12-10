/**
 * Hardware head-pose acceptance shared by companion renderers.
 *
 * Same contract as <ai-tutor-robot>: only fresh, connected `feedback` or
 * `commanded` samples (or explicit `demo` samples from the parent) move the
 * head. Unknown, disconnected or stale samples hold the last accepted pose.
 * A new camera_session_id clears the old live pose, and leaving demo restores
 * the last live pose (or neutral) so demonstration angles never become the
 * held hardware pose. This module never invents PTZ samples or calls APIs.
 */
export const POSE_SOURCES = new Set(['feedback', 'commanded', 'demo']);

export class CompanionPose {
  constructor() {
    this.accepted = { pan_deg: 90, tilt_deg: 90, neutral_pan_deg: 90, neutral_tilt_deg: 90,
      source: 'unknown', connected: false, fresh: false, revision: null };
    this.incoming = { ...this.accepted };
    this.lastLive = null;
    this.following = false;
    this.sessionId = null;
    /** Degrees relative to neutral; positive yaw turns toward screen right, positive pitch looks up. */
    this.head = { yaw: 0, pitch: 0 };
  }

  /**
   * Applies one serialized pose. Returns null for an empty value, `{ error }`
   * for malformed input, otherwise `{ source, held }`.
   */
  read(value) {
    if (!value) return null;
    let pose;
    try { pose = JSON.parse(value); } catch { return { error: 'Pose must be valid JSON.' }; }
    if (!pose || typeof pose !== 'object' || Array.isArray(pose)) return { error: 'Pose must be an object.' };
    this.incoming = { ...pose };
    const sessionId = pose.camera_session_id ?? null;
    if (sessionId !== this.sessionId) {
      this.sessionId = sessionId;
      this.lastLive = null;
      this._accept(this._neutral(pose));
    }
    if (this.accepted.source === 'demo' && pose.source !== 'demo') {
      this._accept(this.lastLive ?? this._neutral(pose));
    }
    const valid = POSE_SOURCES.has(pose.source)
      && (pose.source === 'demo' ? pose.fresh !== false : pose.fresh === true && pose.connected === true)
      && Number.isFinite(pose.pan_deg) && Number.isFinite(pose.tilt_deg)
      && (pose.neutral_pan_deg === undefined || Number.isFinite(pose.neutral_pan_deg))
      && (pose.neutral_tilt_deg === undefined || Number.isFinite(pose.neutral_tilt_deg))
      && (pose.pan_sign === undefined || pose.pan_sign === 1 || pose.pan_sign === -1)
      && (pose.tilt_sign === undefined || pose.tilt_sign === 1 || pose.tilt_sign === -1);
    this.following = valid;
    if (valid) {
      this._accept(pose);
      if (pose.source !== 'demo') this.lastLive = { ...this.accepted };
    }
    return { source: String(pose.source ?? 'unknown'), held: !valid };
  }

  _neutral(pose) {
    const pan = Number.isFinite(pose.neutral_pan_deg) ? pose.neutral_pan_deg : 90;
    const tilt = Number.isFinite(pose.neutral_tilt_deg) ? pose.neutral_tilt_deg : 90;
    return { pan_deg: pan, tilt_deg: tilt, neutral_pan_deg: pan, neutral_tilt_deg: tilt,
      source: 'unknown', connected: false, fresh: false, revision: null,
      camera_session_id: this.sessionId };
  }

  _accept(pose) {
    this.accepted = { ...pose, neutral_pan_deg: pose.neutral_pan_deg ?? 90,
      neutral_tilt_deg: pose.neutral_tilt_deg ?? 90,
      pan_sign: pose.pan_sign ?? 1, tilt_sign: pose.tilt_sign ?? 1 };
    this.head = {
      yaw: (this.accepted.pan_deg - this.accepted.neutral_pan_deg) * this.accepted.pan_sign,
      pitch: (this.accepted.tilt_deg - this.accepted.neutral_tilt_deg) * this.accepted.tilt_sign,
    };
  }
}
