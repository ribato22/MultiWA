// The call-media page functions in a real headless Chrome, against a FAKE WhatsApp Web: the same
// CALL_MEDIA_INIT_SCRIPT and page functions the engine injects, the same Chrome flags, with WA Web's modules
// replaced by small fakes:
// - acceptCall connects after 300 ms (or never, with `hangAccept`);
// - getVoipStackInterface answers at once (or never, with `hangStack`, or only after a busy page, `stackBusyMs`);
// - "WhatsApp's playback" is a 440 Hz oscillator, connected to AudioContext.destination or played through an
//   <audio> element (`playbackVia`), started at accept (or later by the test, with `autoPlayback` off);
// - "WhatsApp's mic capture" is the getUserMedia it gets.
// - a video call (ring(id, true)): the video call UI's bundle, the recorded accepts and camera mutes (or a mute that never
//   returns, with `hangMute`), the caller drawn into a 382×344 canvas.
// (The fake, the browser launch and the page opener are shared with the media integration spec: src/testing/call-media-browser.ts.)
// It proves the guards, the answer flow and its timeout (which also bounds the stack lookup and the accept),
// the hang-up and probe deadlines, that the injected mic carries the announcement (and holds the agent
// meanwhile, and gives the line back when an announcement never ends), the stereo recording (L caller, R heard,
// checked by tone) through both taps and on a page that carried earlier calls, one recorder at a time, its
// handling of failed chunk deliveries and recorder errors, how it picked the caller's tap (the tripwire for a
// wrong pick), that a recording ends with its call (gone from WhatsApp's active call, or ended by the patch's own
// signal) and clears its poll instead of recording the next call, and the real Node wrapper on its own page,
// without WhatsApp: a stop never overtakes its start, a chunk with no sink counts as lost, a guessed caller tap
// is warned about. It automates what was first proven by hand against live WhatsApp Web on 2026-10-29.
// The media bridge runs against a REAL mediasoup router (a worker in this process): the agent is a mediasoup-client
// peer in a second page producing a tone, and the injected microphone is read the way WhatsApp reads it. That proves
// the bridge ends with its call, refuses a call that is over, rolls a failed agent connect back, and leaves
// WhatsApp Web's own tracks alone.
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import * as mediasoup from 'mediasoup';
import { CALL_MEDIA_INIT_SCRIPT, WebJsCallMedia, callMediaBridge, callMediaPage, mediasoupClientBundle, runCallMediaSignal } from '@multiwa/engines';
import type { CallMediaHandle } from '@multiwa/engines';
import { CALL_MEDIA_CODECS } from './media/call-media.service';
import { finalizeWebm } from './recordings/webm-duration';
import { AGENT_RGB, BLACK_RGB, CALLER_RGB, NEAR, agentSeesInPage, cameraCarriesInPage, launchCallMediaBrowser, nearestOf, openFakeWhatsAppPage, recordedPicturesInPage, seeCallerVideoInPage, sineWav, sleep, startTestAgentInPage, until } from '../../testing/call-media-browser';

const { answerActiveCall, hangUpActiveCall, playAnnouncementInPage, probeCallMedia, prepareCallMediaPage, startRecordingInPage, stopRecordingInPage } = callMediaPage;
/** What startRecordingInPage reports on a normal call: the one tap that connected after the answer, no guessing. */
const normalPick = (callerVia: 'destination' | 'element') => ({ callerVia, freshCandidates: 1, fallback: false });

/**
 * Page function: `__intervals` holds the ids of the intervals set since and not cleared, so a poll that stops reading
 * but is never cleared would stay there (`liveIntervals`).
 */
function trackIntervals() {
  const w = window as any;
  const live = (w.__intervals = new Set<number>());
  const setIt = w.setInterval.bind(w);
  const clearIt = w.clearInterval.bind(w);
  w.setInterval = (...args: any[]) => { const id = setIt(...args); live.add(id); return id; };
  w.clearInterval = (id: number) => { live.delete(id); clearIt(id); };
}

describe('call media in a real browser (fake WhatsApp Web)', () => {
  let browser: any;
  let closeBrowser: (() => Promise<void>) | undefined;
  let page: any;
  let url: string;
  const chunks: Buffer[] = [];
  let deliveries = 0; // calls of the Node side of the recording binding
  let failDelivery: (n: number) => boolean = () => false; // the binding throws on the deliveries this picks

  /** A page with the fake WhatsApp Web and our hooks, like the engine's; no recording binding unless `beforeGoto` adds one. */
  const openPage = (beforeGoto?: (p: any) => Promise<void>) => openFakeWhatsAppPage(browser, url, CALL_MEDIA_INIT_SCRIPT, beforeGoto);
  /** A fresh page whose recording binding drops the chunks, for the tests that call the page functions directly. */
  const openRecordingPage = () => openPage((p) => p.exposeFunction('__mwRecordingChunk', (_callId: string, _b64: string) => undefined));

  /**
   * A fresh page with CALL1 answered (the fake caller, 440 Hz, plays from the accept) and a recording of it running;
   * its chunks go to `got`. `__reads` counts the page's looks at WhatsApp's active call: that is what the recorder's
   * poll does, so `looks` tells whether it still runs. `trackIntervals` tells whether the poll is cleared (`liveIntervals`).
   */
  const openRecording = async (got: Buffer[] = []) => {
    const p = await openPage((pg) =>
      pg.exposeFunction('__mwRecordingChunk', (_callId: string, b64: string) => { got.push(Buffer.from(b64, 'base64')); }),
    );
    await p.evaluate(() => {
      const w = window as any;
      const lookUp = w.require;
      w.__reads = 0;
      w.require = (name: string) => { if (name === 'WAWebCallCollection') w.__reads++; return lookUp(name); };
    });
    await p.evaluate(trackIntervals);
    await p.evaluate(answerActiveCall, 'CALL1', 5000);
    const startedAt = Date.now();
    await p.evaluate(startRecordingInPage, 'CALL1', 500);
    return { p, startedAt };
  };
  const recorderState = (p: any) => p.evaluate(() => (window as any).__mwCall.recorder.mr.state);
  /** How many of the intervals set since `openRecording` are still live: the recorder's poll while it records, none after. */
  const liveIntervals = (p: any) => p.evaluate(() => (window as any).__intervals.size);
  /** Makes the page's recorder fail: a track added to the recorded stream errors the MediaRecorder, which then stops. */
  const failRecorder = (p: any) =>
    p.evaluate(() => (window as any).__mwCall.recorder.mr.stream.addTrack(new AudioContext().createMediaStreamDestination().stream.getAudioTracks()[0]));
  /** Waits up to `ms` for the page's recorder to stop; whether it did. */
  const recorderStops = async (p: any, ms: number) => {
    const end = Date.now() + ms;
    while ((await recorderState(p)) !== 'inactive') {
      if (Date.now() > end) return false;
      await sleep(50);
    }
    return true;
  };
  /** How often the page looked at WhatsApp's active call during the next `ms`. */
  const looks = (p: any, ms: number) =>
    p.evaluate(async (wait: number) => {
      const w = window as any;
      const before = w.__reads;
      await new Promise((r) => setTimeout(r, wait));
      return w.__reads - before;
    }, ms);

  /** Levels and tones of a WebM recording, decoded in the browser: which tone sits in which channel. */
  const analyze = (webm: Buffer) =>
    page.evaluate(async (b64: string) => {
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const buf = await new OfflineAudioContext(2, 1, 48000).decodeAudioData(bytes.buffer);
      const rms = (x: Float32Array) => { let s = 0; for (const v of x) s += v * v; return Math.sqrt(s / x.length); };
      // amplitude of one frequency (single-bin DFT), to tell WHICH tone sits in WHICH channel. It is the mean over 50 ms
      // windows (whole cycles of 440, 660 and 880 Hz), not one DFT of the whole recording: a glitch of the capture on a
      // loaded CI runner shifts the tone's phase, and a whole-recording DFT then cancels the tone against itself.
      const tone = (x: Float32Array, hz: number) => {
        const n = Math.round(buf.sampleRate / 20), w = (2 * Math.PI * hz) / buf.sampleRate;
        let sum = 0, windows = 0;
        for (let s = 0; s + n <= x.length; s += n, windows++) {
          let re = 0, im = 0;
          for (let i = 0; i < n; i++) { re += x[s + i] * Math.cos(w * i); im -= x[s + i] * Math.sin(w * i); }
          sum += Math.hypot(re, im) / n;
        }
        return windows ? sum / windows : 0;
      };
      const L = buf.getChannelData(0), R = buf.getChannelData(1);
      return {
        channels: buf.numberOfChannels, left: rms(L), right: rms(R),
        l440: tone(L, 440), l660: tone(L, 660), l880: tone(L, 880), r440: tone(R, 440), r660: tone(R, 660), r880: tone(R, 880),
      };
    }, webm.toString('base64'));

  beforeAll(async () => {
    ({ browser, url, close: closeBrowser } = await launchCallMediaBrowser());
    page = await openPage((p) =>
      p.exposeFunction('__mwRecordingChunk', (_callId: string, b64: string) => {
        deliveries++;
        if (failDelivery(deliveries)) throw new Error('chunk sink down');
        chunks.push(Buffer.from(b64, 'base64'));
      }),
    );
  }, 60_000);

  afterAll(async () => {
    await closeBrowser?.();
  });

  // A failed test must not leave a recorder running into the next one (one that ended with its call is inactive already).
  afterEach(async () => {
    await page.evaluate(() => {
      const c = (window as any).__mwCall;
      if (c?.recorder) {
        if (c.recorder.mr.state !== 'inactive') c.recorder.mr.stop();
        c.recorder.nodes.forEach((n: AudioNode) => n.disconnect());
        c.recorder = null;
      }
    });
  });

  it('prepares the page and reports support', async () => {
    // our hooks are on the document but the page setup has not run: not supported yet
    expect(await page.evaluate(probeCallMedia, 5000)).toEqual({ reasons: ['not_prepared'], waVersion: '2.3000.test', videoSupported: true });
    expect(await page.evaluate(prepareCallMediaPage)).toEqual({ hooks: true, micPermission: 'granted' });
    expect(await page.evaluate(probeCallMedia, 5000)).toEqual({ reasons: [], waVersion: '2.3000.test', videoSupported: true });
  });

  it('refuses another call id, then answers the active call once it connects', async () => {
    await expect(page.evaluate(answerActiveCall, 'OTHER', 5000)).rejects.toThrow('Call is not the active call');
    const r = await page.evaluate(answerActiveCall, 'CALL1', 5000);
    expect(r.connectedAfterMs).toBeGreaterThanOrEqual(250);
    expect(await page.evaluate(() => (window as any).__mwCall.gumCalls)).toBe(1); // WhatsApp took the injected mic
  });

  it('the announcement reaches the injected microphone, holds the agent meanwhile, and restores it after', async () => {
    const levels: number[] = [];
    const gains: number[] = [];
    const playing = page.evaluate(playAnnouncementInPage, 'CALL1', sineWav(660, 1.5).toString('base64'));
    for (let i = 0; i < 8; i++) {
      await new Promise((r) => setTimeout(r, 150));
      levels.push(await page.evaluate(() => (window as any).__fakeWa.level()));
      gains.push(await page.evaluate(() => (window as any).__mwCall.inputs.agent.gain.value));
    }
    const r = await playing;
    expect(r.durationMs).toBe(1500);
    expect(Math.max(...levels)).toBeGreaterThan(0.05);
    expect(gains).toContain(0); // the agent input is silent WHILE the announcement plays
    expect(await page.evaluate(() => (window as any).__mwCall.inputs.agent.gain.value)).toBe(1);
  });

  it('refuses a second announcement while one plays, and a failed announcement does not block the next', async () => {
    const gain = () => page.evaluate(() => (window as any).__mwCall.inputs.agent.gain.value);
    const first = page.evaluate(playAnnouncementInPage, 'CALL1', sineWav(660, 1.5).toString('base64'));
    await new Promise((r) => setTimeout(r, 300));
    await expect(page.evaluate(playAnnouncementInPage, 'CALL1', sineWav(660, 0.3).toString('base64'))).rejects.toThrow('Announcement already playing');
    expect(await gain()).toBe(0); // the refused one did not hand the line back to the agent early
    expect((await first).durationMs).toBe(1500);
    expect(await gain()).toBe(1);
    // not audio: decodeAudioData rejects, and the guard must be released all the same
    await expect(page.evaluate(playAnnouncementInPage, 'CALL1', Buffer.from('not audio').toString('base64'))).rejects.toThrow();
    expect((await page.evaluate(playAnnouncementInPage, 'CALL1', sineWav(660, 0.3).toString('base64'))).durationMs).toBe(300);
  });

  it('an announcement gives the agent input back the gain it had, not full volume', async () => {
    const gain = (v?: number) => page.evaluate((x?: number) => { const g = (window as any).__mwCall.inputs.agent.gain; if (x !== undefined) g.value = x; return g.value; }, v);
    await gain(0.25); // the agent held low before the announcement
    try {
      await page.evaluate(playAnnouncementInPage, 'CALL1', sineWav(660, 0.3).toString('base64'));
      expect(await gain()).toBe(0.25);
    } finally {
      await gain(1);
    }
  });

  // The upload reads the length from the file's headers, which a crafted file can make lie: the page checks what it
  // decoded, before any of it plays.
  it('refuses an announcement that decodes longer than the limit, before any of it plays', async () => {
    const refused = page.evaluate(playAnnouncementInPage, 'CALL1', sineWav(660, 1.5).toString('base64'), 1000).catch((e: Error) => e.message);
    expect(await refused).toBe('Announcement too long: 1.5 s');
    expect(await page.evaluate(() => (window as any).__mwCall.inputs.agent.gain.value)).toBe(1); // the agent is not left held
    expect(await page.evaluate(() => (window as any).__mwCall.announcing)).toBe(false);
    expect((await page.evaluate(playAnnouncementInPage, 'CALL1', sineWav(660, 0.3).toString('base64'), 1000)).durationMs).toBe(300);
  });

  // Played on, it would reach the next call on this page: into the microphone they share, its agent held silent, and
  // that call's own announcement refused while this one "plays".
  it('an announcement ends with its call: cut off 250-500 ms after the end, the agent given back, the line free', async () => {
    const p = await openRecordingPage();
    try {
      await p.evaluate(answerActiveCall, 'CALL1', 5000);
      await p.evaluate(trackIntervals);
      const gain = () => p.evaluate(() => (window as any).__mwCall.inputs.agent.gain.value);
      const started = Date.now();
      const playing = p.evaluate(playAnnouncementInPage, 'CALL1', sineWav(660, 4).toString('base64')).catch((e: Error) => e.message);
      await sleep(600);
      expect(await gain()).toBe(0); // it plays
      await p.evaluate(() => (window as any).__fakeWa.ring('CALL2')); // CALL1 is over: the next call rings
      expect(await playing).toBe('The call ended');
      expect(Date.now() - started).toBeLessThan(2000); // not the 4 s of the file
      expect(await gain()).toBe(1);
      expect(await liveIntervals(p)).toBe(0); // its poll is cleared
      expect((await p.evaluate(playAnnouncementInPage, 'CALL2', sineWav(880, 0.3).toString('base64'))).durationMs).toBe(300);
    } finally {
      await p.close();
    }
  }, 20_000);

  // One read of WhatsApp Web's active call can see a flicker: an announcement cut off on it fails a call that goes on,
  // which is then left unrecorded.
  it('one poll that finds the call gone does not cut an announcement off: it plays through', async () => {
    const p = await openRecordingPage();
    try {
      await p.evaluate(answerActiveCall, 'CALL1', 5000);
      const playing = p.evaluate(playAnnouncementInPage, 'CALL1', sineWav(660, 1.5).toString('base64')).catch((e: Error) => e.message);
      await sleep(400);
      // WhatsApp's active call reads empty ONCE, for exactly one poll: the getter puts the call back on its first read
      await p.evaluate(() => {
        const CC = (window as any).require('WAWebCallCollection');
        const call = CC.activeCall;
        Object.defineProperty(CC, 'activeCall', {
          configurable: true,
          get() { Object.defineProperty(CC, 'activeCall', { value: call, writable: true, configurable: true, enumerable: true }); return null; },
        });
      });
      expect(await playing).toEqual({ durationMs: 1500 });
      expect(await p.evaluate(() => 'value' in Object.getOwnPropertyDescriptor((window as any).require('WAWebCallCollection'), 'activeCall')!)).toBe(true); // a poll did read the empty call
      expect(await p.evaluate(() => (window as any).__mwCall.inputs.agent.gain.value)).toBe(1);
      expect(await p.evaluate(() => (window as any).__mwCall.announcing)).toBe(false);
    } finally {
      await p.close();
    }
  }, 20_000);

  // Nor does one right after the decode: a call that really ended meanwhile is cut off by the poll, 500 ms in.
  it('one read that finds the call gone right after the decode does not refuse an announcement', async () => {
    const p = await openRecordingPage();
    try {
      await p.evaluate(answerActiveCall, 'CALL1', 5000);
      // WhatsApp's active call reads empty ONCE, on the first read once the decode has started
      await p.evaluate(() => {
        const w = window as any;
        const ctx = w.__mwCall.ctx;
        ctx.decodeAudioData = (b: ArrayBuffer) => {
          delete ctx.decodeAudioData; // the prototype's again
          const CC = w.require('WAWebCallCollection');
          const call = CC.activeCall;
          Object.defineProperty(CC, 'activeCall', {
            configurable: true,
            get() { w.__readEmpty = true; Object.defineProperty(CC, 'activeCall', { value: call, writable: true, configurable: true, enumerable: true }); return null; },
          });
          return ctx.decodeAudioData(b);
        };
      });
      const played = await p.evaluate(playAnnouncementInPage, 'CALL1', sineWav(660, 1).toString('base64')).catch((e: Error) => e.message);
      expect(played).toEqual({ durationMs: 1000 });
      expect(await p.evaluate(() => (window as any).__readEmpty)).toBe(true); // a read did find the call gone
    } finally {
      await p.close();
    }
  }, 20_000);

  it('records stereo: the caller on the left, what the caller hears on the right', async () => {
    const from = chunks.length;
    expect(await page.evaluate(startRecordingInPage, 'CALL1', 1000)).toEqual(normalPick('destination'));
    await page.evaluate(playAnnouncementInPage, 'CALL1', sineWav(660, 2).toString('base64'));
    const stop = await page.evaluate(stopRecordingInPage, 'CALL1');
    expect(stop.durationMs).toBeGreaterThanOrEqual(1900);
    const webm = Buffer.concat(chunks.slice(from));
    expect(webm.subarray(0, 4).toString('hex')).toBe('1a45dfa3'); // EBML header
    const ch = await analyze(webm);
    expect(ch.channels).toBe(2);
    expect(ch.left).toBeGreaterThan(0.05);  // the 440 Hz "caller"
    expect(ch.right).toBeGreaterThan(0.05); // the 660 Hz announcement the caller heard
    expect(ch.l440).toBeGreaterThan(ch.l660 * 5); // left = the caller, not the announcement
    expect(ch.r660).toBeGreaterThan(ch.r440 * 5); // right = the announcement, not the caller
  });

  it('recovers from a failed chunk delivery: stopping clears the recorder, so the next recording starts', async () => {
    failDelivery = () => true;
    try {
      await page.evaluate(startRecordingInPage, 'CALL1', 200);
      await new Promise((r) => setTimeout(r, 500));
      await expect(page.evaluate(stopRecordingInPage, 'CALL1')).rejects.toThrow('chunk sink down');
    } finally {
      failDelivery = () => false;
    }
    const before = chunks.length;
    expect(await page.evaluate(startRecordingInPage, 'CALL1', 200)).toEqual(normalPick('destination')); // not "Already recording"
    await new Promise((r) => setTimeout(r, 500));
    expect((await page.evaluate(stopRecordingInPage, 'CALL1')).durationMs).toBeGreaterThanOrEqual(400);
    expect(chunks.length).toBeGreaterThan(before);
  });

  it('a failed chunk delivery loses only that chunk: the later ones still arrive, and stop reports the loss', async () => {
    const lost = deliveries + 2; // the 2nd chunk of this recording
    failDelivery = (n) => n === lost;
    try {
      await page.evaluate(startRecordingInPage, 'CALL1', 200);
      await sleep(1200);
      const stop = await page.evaluate(stopRecordingInPage, 'CALL1').then(() => 'resolved', (e: Error) => e.message);
      expect(deliveries - lost).toBeGreaterThanOrEqual(2); // the chunks after the lost one went through
      expect(stop).toMatch(/1 of \d+ recording chunks were not delivered: chunk sink down/);
    } finally {
      failDelivery = () => false;
    }
  });

  it('refuses a second recording started before any caller audio exists: one recorder, the other is refused', async () => {
    // No tap yet: both starts pass the first "Already recording" check and wait in the tap loop, with the
    // recorder still unclaimed. Whoever leaves the loop first must claim it; the other must be refused.
    await page.evaluate(() => { const c = (window as any).__mwCall; c.savedTaps = c.taps; c.taps = []; });
    const restoreTaps = () => page.evaluate(() => { const c = (window as any).__mwCall; c.taps = c.savedTaps; });
    try {
      const both = Promise.allSettled([page.evaluate(startRecordingInPage, 'CALL1', 1000), page.evaluate(startRecordingInPage, 'CALL1', 1000)]);
      await new Promise((r) => setTimeout(r, 200));
      await restoreTaps();
      const settled = await both;
      const refused = settled.filter((s): s is PromiseRejectedResult => s.status === 'rejected');
      expect(settled.filter((s) => s.status === 'fulfilled')).toHaveLength(1);
      expect(refused).toHaveLength(1);
      expect(refused[0].reason?.message).toContain('Already recording');
      expect((await page.evaluate(stopRecordingInPage, 'CALL1')).durationMs).toBeGreaterThanOrEqual(0); // the one recorder stops cleanly
    } finally {
      await restoreTaps();
    }
  });

  it('the media calls refuse another call id', async () => {
    await expect(page.evaluate(playAnnouncementInPage, 'OTHER', sineWav(660, 0.3).toString('base64'))).rejects.toThrow('Call is not the active call');
    await expect(page.evaluate(startRecordingInPage, 'OTHER', 1000)).rejects.toThrow('Call is not the active call');
    expect(await page.evaluate(startRecordingInPage, 'CALL1', 1000)).toEqual(normalPick('destination'));
    await expect(page.evaluate(stopRecordingInPage, 'OTHER')).rejects.toThrow('Not recording this call');
    expect((await page.evaluate(stopRecordingInPage, 'CALL1')).durationMs).toBeGreaterThanOrEqual(0);
  });

  it('a node WhatsApp disconnects from the destination leaves the tap too, and disconnect keeps its native behaviour', async () => {
    const r = await page.evaluate(async () => {
      const ctx: any = new AudioContext();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      const m = new AudioContext();
      const an = m.createAnalyser();
      m.createMediaStreamSource(ctx.__mwTap.stream).connect(an);
      const buf = new Float32Array(an.fftSize);
      const level = () => { an.getFloatTimeDomainData(buf); let s = 0; for (const v of buf) s += v * v; return Math.sqrt(s / buf.length); };
      await new Promise((res) => setTimeout(res, 300));
      const connected = level();
      gain.disconnect(ctx.destination); // how a page mutes ONE node
      await new Promise((res) => setTimeout(res, 400));
      const disconnected = level();
      let again = 'no error';
      try { gain.disconnect(ctx.destination); } catch (e) { again = (e as Error).name; } // no such connection left: the native error
      osc.stop();
      await ctx.close();
      await m.close();
      return { connected, disconnected, again };
    });
    expect(r.connected).toBeGreaterThan(0.1);
    expect(r.disconnected).toBeLessThan(0.01);
    expect(r.again).toBe('InvalidAccessError');
  });

  it('hangs up the way the End button does', async () => {
    await expect(page.evaluate(hangUpActiveCall, 'OTHER', 5000)).rejects.toThrow('Call is not the active call');
    await page.evaluate(hangUpActiveCall, 'CALL1', 5000);
    expect(await page.evaluate(() => (window as any).__fakeWa.endCalls)).toEqual([[1, true]]);
  });

  it('bounds the hang-up by its timeout when the voip stack never answers, and touches nothing after it', async () => {
    const state = () => page.evaluate(() => ({ ended: (window as any).__fakeWa.endCalls.length, userEndedCall: !!(window as any).require('WAWebCallCollection').activeCall?.userEndedCall }));
    await page.evaluate(() => { const f = (window as any).__fakeWa; f.ring('CALL2'); f.hangStack = true; });
    const before = await state();
    const t0 = Date.now();
    try {
      const outcome = await Promise.race([
        page.evaluate(hangUpActiveCall, 'CALL2', 300).then(() => 'resolved', (e: Error) => e.message),
        sleep(3000).then(() => 'still pending after 3 s'), // a hang is a failure, not a test timeout
      ]);
      expect(outcome).toContain('Call did not end in time');
      expect(Date.now() - t0).toBeLessThan(2000);
      expect(await state()).toEqual({ ended: before.ended, userEndedCall: false }); // set only once the stack is in hand
      await page.evaluate(() => (window as any).__fakeWa.releaseStack()); // the lookup answers late
      await sleep(300);
      expect(await state()).toEqual({ ended: before.ended, userEndedCall: false }); // and nothing ends after the deadline
    } finally {
      await page.evaluate(() => { const f = (window as any).__fakeWa; f.hangStack = false; f.releaseStack?.(); });
    }
  });

  it('the probe reports voip_stack_unavailable at its deadline when the voip stack never answers', async () => {
    await page.evaluate(() => { (window as any).__fakeWa.hangStack = true; });
    const t0 = Date.now();
    try {
      const outcome = await Promise.race([page.evaluate(probeCallMedia, 300), sleep(3000).then(() => 'still pending after 3 s')]);
      expect(outcome).toEqual({ reasons: ['voip_stack_unavailable'], waVersion: '2.3000.test', videoSupported: false });
      expect(Date.now() - t0).toBeLessThan(2000);
    } finally {
      await page.evaluate(() => { const f = (window as any).__fakeWa; f.hangStack = false; f.releaseStack?.(); });
    }
  });

  it('gives up at the timeout when the call is accepted but never connects', async () => {
    await page.evaluate(() => { const f = (window as any).__fakeWa; f.ring('CALL2'); f.connectAfterMs = 60_000; });
    try {
      await expect(page.evaluate(answerActiveCall, 'CALL2', 600)).rejects.toThrow('Call did not connect in time');
    } finally {
      // the 60-s connect must not fire into a later test, and the fake caller's playback stops here
      await page.evaluate(async () => { const f = (window as any).__fakeWa; f.connectAfterMs = 300; clearTimeout(f.connectTimer); await f.stopPlaybacks(); });
    }
  }, 15_000);

  it('bounds the whole answer by its timeout, also when the voip stack never accepts', async () => {
    await page.evaluate(() => { const f = (window as any).__fakeWa; f.ring('CALL2'); f.hangAccept = true; });
    const t0 = Date.now();
    try {
      await expect(page.evaluate(answerActiveCall, 'CALL2', 500)).rejects.toThrow('Call did not connect in time');
    } finally {
      await page.evaluate(() => { (window as any).__fakeWa.hangAccept = false; });
    }
    expect(Date.now() - t0).toBeLessThan(5000); // not puppeteer's protocol timeout (minutes)
  }, 15_000);

  it('bounds the voip stack lookup by the same deadline, and never accepts after it', async () => {
    const accepts = () => page.evaluate(() => (window as any).__fakeWa.accepts);
    await page.evaluate(() => { const f = (window as any).__fakeWa; f.ring('CALL2'); f.hangStack = true; f.accepts = 0; });
    const t0 = Date.now();
    try {
      await expect(page.evaluate(answerActiveCall, 'CALL2', 500)).rejects.toThrow('Call did not connect in time');
      expect(Date.now() - t0).toBeLessThan(5000); // not puppeteer's protocol timeout (minutes)
      // the lookup answers late: the answer is over, so acceptCall must not run now
      await page.evaluate(() => (window as any).__fakeWa.releaseStack());
      await new Promise((r) => setTimeout(r, 300));
      expect(await accepts()).toBe(0);
    } finally {
      await page.evaluate(() => { const f = (window as any).__fakeWa; f.hangStack = false; f.releaseStack?.(); });
    }
  }, 15_000);

  it('does not accept when a busy page returns the stack after the deadline but before the timer could run', async () => {
    await page.evaluate(() => { const f = (window as any).__fakeWa; f.ring('CALL2'); f.stackBusyMs = 700; f.accepts = 0; });
    try {
      await expect(page.evaluate(answerActiveCall, 'CALL2', 400)).rejects.toThrow('Call did not connect in time');
      expect(await page.evaluate(() => (window as any).__fakeWa.accepts)).toBe(0); // the clock decides, not the late timer
    } finally {
      await page.evaluate(() => { (window as any).__fakeWa.stackBusyMs = 0; });
    }
  }, 15_000);

  it('refuses a call that is not the one WhatsApp Web tracks as ours (_multiwaCallId), without accepting it', async () => {
    await page.evaluate(() => { const f = (window as any).__fakeWa; f.ring('CALL3'); f.accepts = 0; (window as any)._multiwaCallId = 'CALL9'; });
    try {
      // CALL3 IS the active call and IS ringing: only the _multiwaCallId guard can refuse it
      await expect(page.evaluate(answerActiveCall, 'CALL3', 2000)).rejects.toThrow('Call is not the active call');
      expect(await page.evaluate(() => (window as any).__fakeWa.accepts)).toBe(0);
    } finally {
      await page.evaluate(() => { (window as any)._multiwaCallId = 'CALL3'; });
    }
  });

  it('an announcement that never ends rejects after its length + 5 s, and gives the line back', async () => {
    const line = () => page.evaluate(() => { const c = (window as any).__mwCall; return { gain: c.inputs.agent.gain.value, announcing: c.announcing }; });
    // A suspended context never reaches the end of the buffer. call.ensure() would resume it at once, so
    // resume() is shadowed (own property) for the duration of the test. createBufferSource() is shadowed too, to
    // watch the announcement's source: a stopped one ends as soon as the context runs again.
    await page.evaluate(async () => {
      const w = window as any;
      const ctx = w.__mwCall.ctx;
      await ctx.suspend();
      ctx.resume = () => Promise.resolve();
      const create = ctx.createBufferSource.bind(ctx);
      w.__sourceEnded = false;
      ctx.createBufferSource = () => { const s = create(); s.addEventListener('ended', () => { w.__sourceEnded = true; }); return s; };
    });
    try {
      const t0 = Date.now();
      const outcome = Promise.race([
        page.evaluate(playAnnouncementInPage, 'CALL3', sineWav(660, 0.3).toString('base64')).then(() => 'resolved', (e: Error) => e.message),
        new Promise<string>((r) => setTimeout(() => r('still pending after 9 s'), 9000)), // a hang is a failure, not a test timeout
      ]);
      await new Promise((r) => setTimeout(r, 1000));
      expect(await line()).toEqual({ gain: 0, announcing: true }); // held: the agent is silent while it "plays"
      expect(await outcome).toContain('Announcement did not finish');
      expect(Date.now() - t0).toBeGreaterThanOrEqual(5200); // 0.3 s of audio + 5 s
      expect(await line()).toEqual({ gain: 1, announcing: false }); // the finally ran: line back, guard released
    } finally {
      await page.evaluate(async () => { const ctx = (window as any).__mwCall.ctx; delete ctx.resume; delete ctx.createBufferSource; await ctx.resume(); });
    }
    // The context runs again, and the cut-off announcement must not come back: it is not heard on the injected
    // mic, and its source is not still playing (the watchdog path stopped it; a source left started would play
    // its 0.3 s into the call now). The level is sampled over 0.4 s; the source has ended by 150 ms.
    const after = await page.evaluate(async () => {
      const w = window as any;
      let level = 0;
      const sample = async (ms: number) => { for (const end = performance.now() + ms; performance.now() < end; ) { level = Math.max(level, w.__fakeWa.level()); await new Promise((r) => setTimeout(r, 20)); } };
      await sample(150);
      const ended = w.__sourceEnded;
      await sample(250);
      return { level, ended };
    });
    expect(after.level).toBeLessThan(0.01);
    expect(after.ended).toBe(true);
    expect((await page.evaluate(playAnnouncementInPage, 'CALL3', sineWav(660, 0.3).toString('base64'))).durationMs).toBe(300);
  }, 25_000);

  it('without our hooks: the probe says hooks_missing, and the call is not answered', async () => {
    await page.evaluate(() => { const w = window as any; w.__savedMwCall = w.__mwCall; delete w.__mwCall; w.__fakeWa.ring('CALL6'); w.__fakeWa.accepts = 0; });
    try {
      expect((await page.evaluate(probeCallMedia, 2000)).reasons).toEqual(['hooks_missing']);
      // answering anyway would put Chrome's fake microphone (a beep) on the call
      await expect(page.evaluate(answerActiveCall, 'CALL6', 2000)).rejects.toThrow('Call media hooks missing');
      expect(await page.evaluate(() => (window as any).__fakeWa.accepts)).toBe(0);
    } finally {
      await page.evaluate(() => { const w = window as any; w.__mwCall = w.__savedMwCall; delete w.__savedMwCall; });
    }
  });

  it('with our hooks but no successful page setup: not_prepared, until the setup succeeds', async () => {
    const p = await openPage();
    try {
      const media = new WebJsCallMedia(() => p, () => true, 'p1');
      const notPrepared = { supported: false, reasons: ['not_prepared'], waVersion: '2.3000.test', videoSupported: false };
      expect(await media.getSupport()).toEqual(notPrepared); // the hooks are there, the setup has not run
      // the setup fails the way a refused microphone permission would
      await p.evaluate(() => { const c = (window as any).__mwCall; c.permittedGetUserMedia = c.realGetUserMedia; c.realGetUserMedia = () => Promise.reject(new Error('Permission denied')); });
      expect(await p.evaluate(prepareCallMediaPage)).toEqual({ hooks: true, micPermission: 'failed: Permission denied' });
      expect(await media.getSupport()).toEqual(notPrepared);
      await p.evaluate(() => { const c = (window as any).__mwCall; c.realGetUserMedia = c.permittedGetUserMedia; });
      expect(await p.evaluate(prepareCallMediaPage)).toEqual({ hooks: true, micPermission: 'granted' });
      expect(await media.getSupport()).toEqual({ supported: true, reasons: [], waVersion: '2.3000.test', videoSupported: true });
    } finally {
      await p.close();
    }
  });

  it('records the CURRENT call on a page that carried earlier calls (closed, leaked and reused playback contexts)', async () => {
    await page.evaluate(async () => {
      const f = (window as any).__fakeWa;
      // the playbacks of earlier calls on this document:
      f.reused = f.play('destination').ctx; // a context WhatsApp keeps, and reuses below for this call
      for (let i = 0; i < 2; i++) { const { ctx } = f.play('destination'); await new Promise((r) => setTimeout(r, 100)); await ctx.close(); } // closed: Chrome keeps their tap tracks "live"
      f.play('destination'); // left open
      for (const p of f.playbacks) { try { p.osc.stop(); } catch {} } // the earlier calls ended: all silent now
      f.ring('CALL4');
      f.autoPlayback = false; // this call's playback starts late, below
    });
    try {
      await page.evaluate(answerActiveCall, 'CALL4', 5000);
      const from = chunks.length;
      const started = page.evaluate(startRecordingInPage, 'CALL4', 500);
      await sleep(200);
      await page.evaluate(() => { const f = (window as any).__fakeWa; f.play('destination', f.reused); }); // this call's playback, in the reused context
      expect(await started).toEqual(normalPick('destination')); // the reused context is noted again: the ONE fresh tap
      await sleep(1500);
      await page.evaluate(stopRecordingInPage, 'CALL4');
      const ch = await analyze(Buffer.concat(chunks.slice(from)));
      expect(ch.left).toBeGreaterThan(0.05); // the caller of THIS call, not the dead or silent tap of an earlier one
      expect(ch.l440).toBeGreaterThan(0.1);
      expect(ch.l440).toBeGreaterThan(ch.l660 * 5);
      await page.evaluate(hangUpActiveCall, 'CALL4', 5000);
    } finally {
      await page.evaluate(async () => { const f = (window as any).__fakeWa; f.autoPlayback = true; delete f.reused; await f.stopPlaybacks(); });
    }
  });

  it('records the caller when WhatsApp plays it through an <audio> element (tap A)', async () => {
    await page.evaluate(() => { const f = (window as any).__fakeWa; f.ring('CALL5'); f.playbackVia = 'element'; });
    try {
      await page.evaluate(answerActiveCall, 'CALL5', 5000);
      const from = chunks.length;
      expect(await page.evaluate(startRecordingInPage, 'CALL5', 500)).toEqual(normalPick('element'));
      await sleep(1500);
      await page.evaluate(stopRecordingInPage, 'CALL5');
      const ch = await analyze(Buffer.concat(chunks.slice(from)));
      expect(ch.left).toBeGreaterThan(0.05);
      expect(ch.l440).toBeGreaterThan(0.1);
      expect(ch.l440).toBeGreaterThan(ch.l660 * 5);
      await page.evaluate(hangUpActiveCall, 'CALL5', 5000);
    } finally {
      await page.evaluate(async () => { const f = (window as any).__fakeWa; f.playbackVia = 'destination'; await f.stopPlaybacks(); });
    }
  });

  it('callerTap waits for a tap of the current call, and only then takes an older one still in use', async () => {
    try {
      const r = await page.evaluate(async () => {
        const f = (window as any).__fakeWa;
        const call = (window as any).__mwCall;
        const early = f.play('destination'); // playing before the answer...
        call.answeredAfter = call.noted; // ...that starts in the same millisecond (what answerActiveCall records)
        const t0 = Date.now();
        const old = await call.callerTap(300);
        const waited = Date.now() - t0;
        const current = f.play('destination'); // this call's playback
        const fresh = await call.callerTap(300);
        const pick = (t: any) => t && { freshCandidates: t.freshCandidates, fallback: t.fallback };
        return { waited, old: old?.owner === early.ctx, fresh: fresh?.owner === current.ctx, oldPick: pick(old), freshPick: pick(fresh) };
      });
      expect(r).toEqual({
        waited: expect.any(Number),
        old: true,
        fresh: true,
        oldPick: { freshCandidates: 0, fallback: true }, // the older tap is a fallback, and says so
        freshPick: { freshCandidates: 1, fallback: false },
      });
      expect(r.waited).toBeGreaterThanOrEqual(300);
    } finally {
      await page.evaluate(() => (window as any).__fakeWa.stopPlaybacks());
    }
  });

  it('the real wrapper on its own page: binds the recording, refuses a second start without cutting the first, stops only its call', async () => {
    const page2 = await openPage(); // no binding of its own: the wrapper binds it
    try {
      // without the binding a recording would lose every chunk: refused at once
      await expect(page2.evaluate(startRecordingInPage, 'CALL1', 1000)).rejects.toThrow('Recording binding missing');
      const media = new WebJsCallMedia(() => page2, () => true, 'p1');
      await media.preparePage();
      expect(await page2.evaluate(() => ({ binding: typeof (window as any).__mwRecordingChunk, prepared: (window as any).__mwCall.prepared }))).toEqual({ binding: 'function', prepared: true });
      expect(await media.getSupport()).toEqual({ supported: true, reasons: [], waVersion: '2.3000.test', videoSupported: true });
      await media.answer('CALL1'); // the fake caller starts playing at accept
      const first: Buffer[] = [];
      const second: Buffer[] = [];
      await media.startRecording('CALL1', (c) => first.push(c));
      await expect(media.startRecording('CALL1', (c) => second.push(c))).rejects.toThrow('Already recording');
      // the running recording keeps its sink: its first chunk (5-s timeslice) comes AFTER the refused start
      expect(await until(() => first.length > 0, 8000)).toBe(true);
      await expect(media.stopRecording('OTHER')).rejects.toThrow('Not recording this call');
      expect((await media.stopRecording('CALL1')).durationMs).toBeGreaterThanOrEqual(5000);
      expect(second).toHaveLength(0);
      const ch = await analyze(Buffer.concat(first));
      expect(ch.left).toBeGreaterThan(0.05);
      expect(ch.l440).toBeGreaterThan(ch.l660 * 5); // the fake caller, on the left
    } finally {
      await page2.close();
    }
  }, 20_000);

  it('the real wrapper counts a binding puppeteer kept from its own failed attempt as bound', async () => {
    const page3 = await openPage();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      // puppeteer takes the binding name before it awaits anything, so an attempt that fails after that leaves it taken
      const expose = page3.exposeFunction.bind(page3);
      let attempts = 0;
      page3.exposeFunction = async (name: string, fn: any) => {
        attempts++;
        await expose(name, fn);
        if (attempts === 1) throw new Error('Protocol error: Target closed');
      };
      const media = new WebJsCallMedia(() => page3, () => true, 'p1');
      await media.preparePage(); // logged, and the rest of the setup still ran
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('recording binding'));
      expect(await page3.evaluate(() => (window as any).__mwCall.prepared)).toBe(true);
      await media.answer('CALL1');
      const got: Buffer[] = [];
      await media.startRecording('CALL1', (c) => got.push(c)); // binds again: "already exists" means still ours
      expect(attempts).toBe(2);
      await sleep(300);
      await media.stopRecording('CALL1');
      expect(got.length).toBeGreaterThan(0); // the chunks come through the binding of the first attempt
    } finally {
      warn.mockRestore();
      await page3.close();
    }
  });

  it.each([
    ['at once', 0],
    ['while its start waits in the page for a caller tap', 300],
  ])('a stop that arrives %s waits for its start instead of overtaking it: no orphan recorder, no stuck slot', async (_when, delayMs) => {
    const p = await openPage();
    try {
      const media = new WebJsCallMedia(() => p, () => true, 'p1');
      await media.preparePage();
      // A fresh page has no caller audio, so the start waits in the page for a tap.
      const order: string[] = [];
      const start = media.startRecording('CALL1', () => undefined).then(() => order.push('start'));
      await sleep(delayMs);
      const stop = media.stopRecording('CALL1').then(() => { order.push('stop'); return 'resolved'; }, (e: Error) => e.message);
      await sleep(300);
      await p.evaluate(() => { (window as any).__fakeWa.play('destination'); }); // the caller's audio appears: the start can go on
      await start;
      expect(await stop).toBe('resolved'); // not "Not recording" with the slot freed under the running start
      expect(order).toEqual(['start', 'stop']); // the stop did not overtake the start
      expect(await p.evaluate(() => (window as any).__mwCall.recorder)).toBeNull(); // no orphan recorder left running
      const second: Buffer[] = [];
      await media.startRecording('CALL1', (c) => second.push(c)); // not "Already recording"
      await sleep(300);
      await media.stopRecording('CALL1');
      expect(second.length).toBeGreaterThan(0);
    } finally {
      await p.close();
    }
  }, 20_000);

  it('a stop that waited for a start that failed says "Not recording", not the start\'s error, and the slot is free', async () => {
    const p = await openPage();
    try {
      const media = new WebJsCallMedia(() => p, () => true, 'p1');
      await media.preparePage();
      // CALL9 is not the active call: the start is refused in the page at once
      const start = media.startRecording('CALL9', () => undefined).then(() => 'started', (e: Error) => e.message);
      const stop = media.stopRecording('CALL9').then(() => 'stopped', (e: Error) => e.message);
      expect(await start).toBe('Call is not the active call');
      expect(await stop).toBe('Not recording');
      await expect(media.startRecording('CALL9', () => undefined)).rejects.toThrow('Call is not the active call'); // the page's refusal, not "Already recording"
    } finally {
      await p.close();
    }
  });

  it('stopRecording needs no WhatsApp readiness (the page outlives a disconnect), a start does', async () => {
    const p = await openPage();
    try {
      let ready = true;
      const media = new WebJsCallMedia(() => p, () => ready, 'p1');
      await media.preparePage();
      await media.answer('CALL1'); // the fake caller starts playing at accept
      await media.startRecording('CALL1', () => undefined);
      ready = false; // a `disconnected` event, with the page still alive and our recorder in it
      await expect(media.startRecording('CALL1', () => undefined)).rejects.toThrow('Client not ready');
      expect((await media.stopRecording('CALL1')).durationMs).toBeGreaterThanOrEqual(0); // not "Client not ready"
      expect(await p.evaluate(() => (window as any).__mwCall.recorder)).toBeNull();
    } finally {
      await p.close();
    }
  });

  it('stopRecording with no page at all rejects, and still frees the slot', async () => {
    const stub = { exposeFunction: async () => undefined, evaluate: async () => normalPick('destination') };
    let current: any = stub;
    const media = new WebJsCallMedia(() => current, () => true, 'p1');
    await media.startRecording('CALL1', () => undefined);
    current = null;
    await expect(media.stopRecording('CALL1')).rejects.toThrow('Client not ready');
    current = stub;
    await media.startRecording('CALL1', () => undefined); // not "Already recording"
  });

  it('a chunk that reaches the binding with no recording slot counts as lost instead of vanishing', async () => {
    const p = await openPage();
    try {
      const media = new WebJsCallMedia(() => p, () => true, 'p1');
      await media.preparePage(); // binds
      await media.answer('CALL1');
      await p.evaluate(startRecordingInPage, 'CALL1', 200); // a recorder the wrapper knows nothing about: its chunks have no sink
      await sleep(700);
      await expect(p.evaluate(stopRecordingInPage, 'CALL1')).rejects.toThrow(/recording chunks were not delivered: No recording in progress/);
    } finally {
      await p.close();
    }
  });

  it('a chunk carries its call id: one of another call is lost, not handed to the recording that holds the slot', async () => {
    // An earlier start whose evaluate rejected in Node can leave an orphan recorder in the page; its chunks must
    // never reach the recording of another call.
    const p = await openPage();
    try {
      const media = new WebJsCallMedia(() => p, () => true, 'p1');
      await media.preparePage(); // binds
      const got: Buffer[] = [];
      // A fresh page has no caller audio: the start holds the slot while it waits in the page for a tap.
      const start = media.startRecording('CALL1', (c) => got.push(c));
      start.catch(() => undefined); // a failed assertion closes the page under it: no unhandled rejection on top
      await sleep(300);
      const send = (callId: string) =>
        p.evaluate((id: string) => (window as any).__mwRecordingChunk(id, btoa('x')).then(() => 'delivered', (e: Error) => e.message), callId);
      expect(await send('CALL0')).toBe('Not recording this call');
      expect(got).toHaveLength(0);
      expect(await send('CALL1')).toBe('delivered');
      expect(got.map(String)).toEqual(['x']);
      await p.evaluate(() => { (window as any).__fakeWa.play('destination'); }); // the caller's audio appears: the start finishes
      await start;
      await media.stopRecording('CALL1');
    } finally {
      await p.close();
    }
  });

  it('refuses to record a call that ended while its start waited for a caller tap', async () => {
    const p = await openRecordingPage();
    try {
      // a fresh page has no caller audio, so the start waits for a tap
      const start = p.evaluate(startRecordingInPage, 'CALL1', 500).then(() => 'recording', (e: Error) => e.message);
      await sleep(300);
      await p.evaluate(hangUpActiveCall, 'CALL1', 5000); // the call ends meanwhile...
      await p.evaluate(() => { (window as any).__fakeWa.play('destination'); }); // ...and a tap turns up all the same
      expect(await start).toBe('Call is not the active call'); // not a recorder on a call that is gone
      expect(await p.evaluate(() => (window as any).__mwCall.recorder)).toBeNull();
    } finally {
      await p.close();
    }
  });

  it('a recording ends with its call: it does not go on to record the next call, and stop reports the time of the end', async () => {
    const got: Buffer[] = [];
    const { p, startedAt } = await openRecording(got);
    try {
      await p.evaluate(playAnnouncementInPage, 'CALL1', sineWav(660, 1.2).toString('base64')); // CALL1's own announcement
      // CALL1 ends: its caller falls silent (WhatsApp keeps the context, and may reuse it) and the next call rings
      await p.evaluate(() => { const f = (window as any).__fakeWa; f.playbacks[0].osc.stop(); f.ring('CALL2'); });
      const ended = Date.now() - startedAt;
      await sleep(1500); // the recorder takes 250-500 ms to see it; the next call's audio only starts after that
      await p.evaluate(() => { const f = (window as any).__fakeWa; f.play('destination', f.playbacks[0].ctx, 880); }); // its caller, same context
      await p.evaluate(playAnnouncementInPage, 'CALL2', sineWav(880, 1).toString('base64')); // and its announcement
      expect(await recorderState(p)).toBe('inactive');
      const stop = await p.evaluate(stopRecordingInPage, 'CALL1'); // the late stop still collects the recording
      expect(stop.durationMs).toBeGreaterThan(1200); // at least CALL1's announcement
      expect(stop.durationMs).toBeLessThan(ended + 1500); // up to the end, not up to this stop, about 2.5 s later
      const ch = await analyze(Buffer.concat(got));
      expect(ch.l440, JSON.stringify(ch)).toBeGreaterThan(0.1); // CALL1's caller was recorded...
      expect(ch.r660).toBeGreaterThan(0.05); // ...and its announcement
      expect(ch.l880).toBeLessThan(0.02); // nothing of the next call, on either channel
      expect(ch.r880).toBeLessThan(0.02);
    } finally {
      await p.close();
    }
  }, 20_000);

  it.each([
    ['the call is hung up', (p: any) => p.evaluate(hangUpActiveCall, 'CALL1', 5000)],
    [
      'the call state cannot be read',
      (p: any) => p.evaluate(() => { const w = window as any; w.require = () => { w.__reads++; throw new Error('module registry gone'); }; }),
    ],
  ])('a recording ends by itself when %s, and its poll ends with it', async (_when, end) => {
    const { p } = await openRecording();
    try {
      expect(await looks(p, 600)).toBeGreaterThan(0); // the recorder polls its call
      expect(await liveIntervals(p)).toBe(1); // the poll is the one interval, so the check below can see it leak
      await end(p);
      expect(await recorderStops(p, 2000)).toBe(true);
      expect(await looks(p, 700)).toBe(0); // and has stopped polling
      expect((await p.evaluate(stopRecordingInPage, 'CALL1')).durationMs).toBeGreaterThan(0); // still collectable
      expect(await liveIntervals(p)).toBe(0); // and its interval is cleared, not just idle
    } finally {
      await p.close();
    }
  }, 20_000);

  it.each([
    ['stopRecording is called', (p: any) => p.evaluate(stopRecordingInPage, 'CALL1')],
    [
      'the recorder fails',
      async (p: any) => {
        await failRecorder(p);
        expect(await recorderStops(p, 2000)).toBe(true);
      },
    ],
  ])('the poll ends with the recorder when %s', async (_when, stop) => {
    const { p } = await openRecording();
    try {
      expect(await looks(p, 600)).toBeGreaterThan(0);
      expect(await liveIntervals(p)).toBe(1);
      await stop(p);
      expect(await looks(p, 700)).toBe(0);
      expect(await liveIntervals(p)).toBe(0);
    } finally {
      await p.close();
    }
  }, 20_000);

  it('a recording also ends when the patch reports its call ended (it clears _multiwaCallId), though the call still holds the slot', async () => {
    const { p, startedAt } = await openRecording();
    try {
      // State 0 alone is no end: a call that was just set reads 0 until its state arrives.
      await p.evaluate(() => { (window as any).require('WAWebCallCollection').activeCall.state = 0; });
      await sleep(800); // several polls
      expect(await recorderState(p)).toBe('recording');
      // What the whatsapp-web.js patch does for a known call that comes back in state 0: it reports the end and clears
      // the id. WhatsApp's active call still holds the call, and an unset id passes the call-id guard.
      await p.evaluate(() => { (window as any)._multiwaCallId = null; });
      const ended = Date.now() - startedAt;
      expect(await recorderStops(p, 1500)).toBe(true);
      await sleep(1500); // the late stop comes long after the end
      const stop = await p.evaluate(stopRecordingInPage, 'CALL1');
      expect(stop.durationMs).toBeGreaterThan(ended); // after the end...
      expect(stop.durationMs).toBeLessThan(ended + 1000); // ...but up to the recorder's stop, not up to this stop, 1.5+ s later
      expect(await liveIntervals(p)).toBe(0);
    } finally {
      await p.close();
    }
  }, 20_000);

  it('a call the patch reports ended while the start waits for a caller tap is refused, not recorded', async () => {
    const p = await openRecordingPage();
    try {
      // a fresh page has no caller audio, so the start waits for a tap
      const start = p.evaluate(startRecordingInPage, 'CALL1', 500);
      start.catch(() => undefined); // asserted below; an earlier failure must not surface as an unhandled rejection
      await sleep(300);
      await p.evaluate(() => { (window as any)._multiwaCallId = null; }); // the patch reports the end; the call stays in the slot
      await p.evaluate(() => { (window as any).__fakeWa.play('destination'); }); // a tap turns up all the same
      await expect(start).rejects.toThrow('Call is not the active call');
      expect(await p.evaluate(() => (window as any).__mwCall.recorder)).toBeNull();
    } finally {
      await p.close();
    }
  }, 20_000);

  it('a call the patch never tracked (no _multiwaCallId when the recording starts) is not ended by the unset id', async () => {
    const p = await openRecordingPage();
    try {
      await p.evaluate(() => { delete (window as any)._multiwaCallId; });
      await p.evaluate(answerActiveCall, 'CALL1', 5000);
      await p.evaluate(startRecordingInPage, 'CALL1', 500);
      await sleep(1200); // several polls
      expect(await recorderState(p)).toBe('recording'); // judged by the call-id guard alone
      await p.evaluate(() => (window as any).__fakeWa.ring('CALL2')); // the slot changes: now it ends
      expect(await recorderStops(p, 2000)).toBe(true);
    } finally {
      await p.close();
    }
  }, 20_000);

  it('a recorder that fails is reported by stop, which still frees the slot: the next recording starts', async () => {
    const { p } = await openRecording();
    try {
      await failRecorder(p);
      expect(await recorderStops(p, 2000)).toBe(true);
      // the recording is shorter than its call, and stop says so instead of resolving as if it had ended with the call
      await expect(p.evaluate(stopRecordingInPage, 'CALL1')).rejects.toThrow(/Recorder failed: InvalidModificationError/);
      expect(await p.evaluate(startRecordingInPage, 'CALL1', 500)).toEqual(normalPick('destination')); // not "Already recording"
      await sleep(500);
      expect((await p.evaluate(stopRecordingInPage, 'CALL1')).durationMs).toBeGreaterThanOrEqual(400); // and records fine
    } finally {
      await p.close();
    }
  }, 20_000);

  it('a recorder failure and lost chunks are reported together, in one message', async () => {
    const p = await openPage((pg) => pg.exposeFunction('__mwRecordingChunk', () => { throw new Error('chunk sink down'); }));
    try {
      await p.evaluate(answerActiveCall, 'CALL1', 5000);
      await p.evaluate(startRecordingInPage, 'CALL1', 200);
      await sleep(500); // chunks are lost already
      await failRecorder(p);
      expect(await recorderStops(p, 2000)).toBe(true);
      await expect(p.evaluate(stopRecordingInPage, 'CALL1')).rejects.toThrow(
        /Recorder failed: InvalidModificationError.*; \d+ of \d+ recording chunks were not delivered: chunk sink down/,
      );
    } finally {
      await p.close();
    }
  }, 20_000);

  it('one poll that finds the call gone does not end a recording; the call really gone does', async () => {
    const { p } = await openRecording();
    try {
      // WhatsApp's active call reads empty ONCE, for exactly one poll: the getter puts the call back on its first read
      await p.evaluate(() => {
        const CC = (window as any).require('WAWebCallCollection');
        const call = CC.activeCall;
        Object.defineProperty(CC, 'activeCall', {
          configurable: true,
          get() { Object.defineProperty(CC, 'activeCall', { value: call, writable: true, configurable: true, enumerable: true }); return null; },
        });
      });
      await sleep(1200); // several polls
      const seen = await p.evaluate(() => 'value' in Object.getOwnPropertyDescriptor((window as any).require('WAWebCallCollection'), 'activeCall')!);
      expect(seen).toBe(true); // a poll did read the empty call...
      expect(await recorderState(p)).toBe('recording'); // ...and the recording went on
      await p.evaluate(() => (window as any).__fakeWa.ring('CALL2')); // now it is gone for good
      expect(await recorderStops(p, 2000)).toBe(true);
    } finally {
      await p.close();
    }
  }, 20_000);

  it('startRecordingInPage reports how it chose the caller: one fresh tap is normal, two is a guess', async () => {
    const p = await openRecordingPage();
    try {
      await p.evaluate(answerActiveCall, 'CALL1', 5000); // the fake caller plays at accept: ONE context connects after the answer
      expect(await p.evaluate(startRecordingInPage, 'CALL1', 500)).toEqual(normalPick('destination'));
      await p.evaluate(stopRecordingInPage, 'CALL1');
      await p.evaluate(() => { (window as any).__fakeWa.play('destination'); }); // a second context connects after the answer
      expect(await p.evaluate(startRecordingInPage, 'CALL1', 500)).toEqual({ callerVia: 'destination', freshCandidates: 2, fallback: false });
      await p.evaluate(stopRecordingInPage, 'CALL1');
    } finally {
      await p.close();
    }
  });

  it('the real wrapper warns once, naming the profile and the call, when the caller tap is a guess', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const p = await openPage();
    try {
      const media = new WebJsCallMedia(() => p, () => true, 'p1');
      await media.preparePage();
      await media.answer('CALL1'); // one context connects after the answer: nothing to warn about
      await media.startRecording('CALL1', () => undefined);
      await media.stopRecording('CALL1');
      expect(warn).not.toHaveBeenCalled();
      await p.evaluate(() => { (window as any).__fakeWa.play('destination'); }); // a second one: which is the caller?
      await media.startRecording('CALL1', () => undefined);
      await media.stopRecording('CALL1');
      expect(warn).toHaveBeenCalledTimes(1);
      const line = String(warn.mock.calls[0][0]);
      expect(line).toContain('Call CALL1 for profile p1');
      expect(line).toContain('2 fresh candidates');
    } finally {
      warn.mockRestore();
      await p.close();
    }
  });

  it('the wrapper warns for the older-tap fallback too, and keeps line breaks out of the log line', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const fallback = { callerVia: 'element', freshCandidates: 0, fallback: true };
      const media = new WebJsCallMedia(() => ({ exposeFunction: async () => undefined, evaluate: async () => fallback }), () => true, 'p\n1');
      await media.startRecording('CALL\n1', () => undefined);
      expect(warn).toHaveBeenCalledTimes(1);
      const line = String(warn.mock.calls[0][0]);
      expect(line).toContain('Call CALL1 for profile p1');
      expect(line).toContain('older tap');
      expect(line).not.toMatch(/[\r\n]/);
    } finally {
      warn.mockRestore();
    }
  });

  it('the wrapper fails closed: a reason it does not know reads as page_error, and a failing probe logs once', async () => {
    const newer = new WebJsCallMedia(() => ({ evaluate: async () => ({ reasons: ['web_calling_disabled', 'from_a_newer_page'], waVersion: 'x' }) }), () => true, 'p1');
    expect(await newer.getSupport()).toEqual({ supported: false, reasons: ['web_calling_disabled', 'page_error'], waVersion: 'x', videoSupported: false });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const broken = new WebJsCallMedia(() => ({ evaluate: async () => { throw new Error('Execution context was\ndestroyed'); } }), () => true, 'p1');
      expect(await broken.getSupport()).toEqual({ supported: false, reasons: ['page_error'] });
      expect(await broken.getSupport()).toEqual({ supported: false, reasons: ['page_error'] });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toContain('Execution context wasdestroyed'); // one line, as clean() makes it
    } finally {
      warn.mockRestore();
    }
  });

  describe('a video call', () => {
    it("every camera WhatsApp Web asks for is ours, never Chromium's fake device: black, and with the microphone when both are asked for", async () => {
      const p = await openPage();
      try {
        const got = await p.evaluate(async () => {
          const md = navigator.mediaDevices;
          const both: any = await md.getUserMedia({ audio: { echoCancellation: true }, video: { width: { ideal: 640 }, height: { ideal: 480 } } });
          const first: any = await md.getUserMedia({ video: true });
          first.getVideoTracks()[0].stop(); // WhatsApp Web stops its camera when a call ends...
          const camera: any = await md.getUserMedia({ video: true }); // ...and the next call still gets a live one
          (window as any).__fakeWa.camStream = camera; // what cameraCarriesInPage looks at
          return {
            both: [both.__mwOwn === true, both.getAudioTracks().length, both.getVideoTracks().length],
            camera: [camera.__mwOwn === true, camera.getAudioTracks().length, camera.getVideoTracks()[0].readyState],
            mics: (window as any).__mwCall.gumCalls,
            canvasesInDocument: document.querySelectorAll('canvas').length,
          };
        });
        expect(got).toEqual({ both: [true, 1, 1], camera: [true, 0, 'live'], mics: 1, canvasesInDocument: 0 });
        expect(await until(async () => (await cameraCarriesInPage(p, BLACK_RGB)) < NEAR, 5_000)).toBe(true);
      } finally {
        await p.close();
      }
    });

    it('the camera is drawn only while a camera it handed out is live, and drawn again for the next one', async () => {
      const p = await openPage();
      try {
        await p.evaluate(trackIntervals); // the camera's redraw is the one interval this page sets
        await p.evaluate(async () => {
          const md = navigator.mediaDevices;
          (window as any).__cams = [await md.getUserMedia({ video: true }), await md.getUserMedia({ audio: true, video: true })];
        });
        expect(await liveIntervals(p)).toBe(1); // one redraw, whatever the number of cameras handed out
        await p.evaluate(() => (window as any).__cams[0].getVideoTracks()[0].stop());
        await sleep(300); // several redraws
        expect(await liveIntervals(p)).toBe(1); // the other camera is still live
        await p.evaluate(() => (window as any).__cams[1].getVideoTracks()[0].stop()); // WhatsApp Web stops its camera when a call ends
        expect(await until(async () => (await liveIntervals(p)) === 0, 1000)).toBe(true); // the redraw is cleared, not just idle
        expect(await p.evaluate(() => (window as any).__mwCall.camera.clones.length)).toBe(0); // and the stopped cameras are let go of
        // the next call's camera: drawn again, so a stream of frames reaches it. One frame does not show that: Chrome hands a
        // fresh clone at most one frame of the canvas as it was, drawn again or not (a canvas that does not change sends no more)
        const frames = await p.evaluate(async () => {
          const view = document.createElement('video');
          view.muted = true;
          view.srcObject = await navigator.mediaDevices.getUserMedia({ video: true });
          view.play().catch(() => {});
          await new Promise((r) => setTimeout(r, 2000));
          return view.getVideoPlaybackQuality().totalVideoFrames;
        });
        expect(await liveIntervals(p)).toBe(1);
        expect(frames).toBeGreaterThanOrEqual(2); // about 30 when it is drawn again, none or one when not
      } finally {
        await p.close();
      }
    });

    /** What the fake saw of the answer: the video call UI loaded, the accepts, the camera taken being ours, the caller drawn. */
    const answered = (p: any) =>
      p.evaluate(() => {
        const f = (window as any).__fakeWa;
        return { bundle: f.bundleLoaded, accepts: f.acceptArgs, camera: f.camStream?.__mwOwn === true, caller: !!f.callerCanvas };
      });

    it('is answered the way WhatsApp Web answers one: its video call UI first, then the accept with the camera off; the camera it takes is black', async () => {
      const p = await openPage();
      try {
        await p.evaluate(() => (window as any).__fakeWa.ring('CALL1', true));
        expect(await p.evaluate(answerActiveCall, 'CALL1', 5000, true)).toEqual({ connectedAfterMs: expect.any(Number), video: true });
        expect(await answered(p)).toEqual({ bundle: true, accepts: [[true, false, null]], camera: true, caller: true });
        expect(await until(async () => (await cameraCarriesInPage(p, BLACK_RGB)) < NEAR, 5_000)).toBe(true);
      } finally {
        await p.close();
      }
    });

    it('answered as voice it still takes a camera, ours; without the video call UI WhatsApp Web draws no caller', async () => {
      const p = await openPage();
      try {
        await p.evaluate(() => (window as any).__fakeWa.ring('CALL1', true));
        expect(await p.evaluate(answerActiveCall, 'CALL1', 5000)).toEqual({ connectedAfterMs: expect.any(Number), video: false });
        expect(await answered(p)).toEqual({ bundle: false, accepts: [[true, false, null]], camera: true, caller: false });
      } finally {
        await p.close();
      }
    });

    it('a video call UI that does not load answers the call as voice instead of failing it, and says why', async () => {
      const p = await openPage();
      try {
        await p.evaluate(() => { const f = (window as any).__fakeWa; f.ring('CALL1', true); f.bundleFails = true; });
        expect(await p.evaluate(answerActiveCall, 'CALL1', 5000, true)).toEqual({
          connectedAfterMs: expect.any(Number),
          video: false,
          videoError: 'ChunkLoadError: the video call bundle did not load',
        });
        expect(await answered(p)).toEqual({ bundle: false, accepts: [[true, false, null]], camera: true, caller: false });
      } finally {
        await p.close();
      }
    });

    it('the one deadline covers the video call UI too: one that never loads fails the answer, and nothing is accepted', async () => {
      const p = await openPage();
      try {
        await p.evaluate(() => { const f = (window as any).__fakeWa; f.ring('CALL1', true); f.bundleHangs = true; });
        const t0 = Date.now();
        await expect(p.evaluate(answerActiveCall, 'CALL1', 500, true)).rejects.toThrow('Call did not connect in time');
        expect(Date.now() - t0).toBeLessThan(3000);
        expect(await p.evaluate(() => (window as any).__fakeWa.accepts)).toBe(0);
      } finally {
        await p.close();
      }
    });

    it('a call that ends while the video call UI loads is not accepted: the answer fails', async () => {
      const p = await openPage();
      try {
        await p.evaluate(() => { const f = (window as any).__fakeWa; f.ring('CALL1', true); f.bundleHangs = true; });
        const answering = p.evaluate(answerActiveCall, 'CALL1', 5000, true).then(() => 'answered', (e: Error) => e.message);
        expect(await until(() => p.evaluate(() => !!(window as any).__fakeWa.releaseBundle), 2000)).toBe(true); // it loads
        // the caller hangs up meanwhile, and only then does the video call UI finish loading
        await p.evaluate(() => { const w = window as any; w.require('WAWebCallCollection').activeCall = null; w.__fakeWa.releaseBundle(); });
        expect(await answering).toBe('Call ended before it connected');
        expect(await p.evaluate(() => (window as any).__fakeWa.accepts)).toBe(0);
      } finally {
        await p.close();
      }
    });

    it("a number whose calls WhatsApp keeps off WhatsApp Web (its calling UI on, its voip download off) says so, never 'changed'", async () => {
      const p = await openPage();
      try {
        await p.evaluate(prepareCallMediaPage);
        // Live, a WhatsApp Business number: enable_web_calling off, so WhatsApp Web never loads its voip stack, and the
        // stack lookup answers null.
        await p.evaluate(() => {
          const w = window as any;
          w.require('WAWebVoipGatingUtils').isVoipDownloadEnabled = () => false;
          w.require('WAWebVoipStackInterface').getVoipStackInterface = async () => null;
        });
        expect(await p.evaluate(probeCallMedia, 2000)).toEqual({ reasons: ['web_calling_disabled'], waVersion: '2.3000.test', videoSupported: false });
      } finally {
        await p.close();
      }
    });

    it('the probe reports video apart from voice: without the video call UI or the camera mute, voice is still supported', async () => {
      const p = await openPage();
      try {
        await p.evaluate(prepareCallMediaPage);
        expect(await p.evaluate(probeCallMedia, 2000)).toEqual({ reasons: [], waVersion: '2.3000.test', videoSupported: true });
        await p.evaluate(async () => {
          const s = await (window as any).require('WAWebVoipStackInterface').getVoipStackInterface();
          (window as any).__mute = s.setCallVideoMute;
          delete s.setCallVideoMute;
        });
        expect(await p.evaluate(probeCallMedia, 2000)).toEqual({ reasons: [], waVersion: '2.3000.test', videoSupported: false });
        await p.evaluate(async () => {
          const w = window as any;
          (await w.require('WAWebVoipStackInterface').getVoipStackInterface()).setCallVideoMute = w.__mute;
          const lookUp = w.require;
          w.require = (name: string) => { if (name === 'WAWebVoipUiVideoCallLoadable') throw new Error(`unknown module ${name}`); return lookUp(name); };
        });
        expect(await p.evaluate(probeCallMedia, 2000)).toEqual({ reasons: [], waVersion: '2.3000.test', videoSupported: false });
      } finally {
        await p.close();
      }
    });
  });

  describe('the media bridge, against a real mediasoup router', () => {
    type Op = 'rtpCapabilities' | 'createTransport' | 'connectTransport' | 'produce' | 'consume' | 'resumeConsumer' | 'closeConsumer';
    interface Knobs {
      delay?: Partial<Record<Op, number>>; // the room answers this operation late
      failOnce?: Partial<Record<Op, boolean>>; // the room refuses this operation, once
      badConsume?: boolean; // the room hands out consumer options mediasoup-client cannot use
      refuseVideo?: boolean; // the room refuses video producers, as a voice room does
    }
    let worker: mediasoup.types.Worker;
    let router: mediasoup.types.Router;
    let agentPage: any;
    let agentProducerId = '';
    let agentVideoProducerId = '';

    /**
     * The coordinator's room reduced to what the bridge needs: CallMediaSignaling over the real router, with knobs for
     * a late or refused operation. `ops` is what it was asked, `directions` the transports and `producers` and
     * `consumers` what it created (a consumer says if it was closed).
     */
    const makeRoom = (knobs: Knobs = {}) => {
      const transports = new Map<string, mediasoup.types.WebRtcTransport>();
      const consumers: mediasoup.types.Consumer[] = [];
      const producers: mediasoup.types.Producer[] = [];
      const directions: string[] = [];
      const ops: Op[] = [];
      const gate = async (op: Op) => {
        ops.push(op);
        if (knobs.failOnce?.[op]) {
          delete knobs.failOnce[op];
          throw new Error(`${op} refused`);
        }
        await sleep(knobs.delay?.[op] ?? 0);
      };
      const transport = (id: string) => transports.get(id)!;
      return {
        ops,
        consumers,
        producers,
        directions,
        async rtpCapabilities() { await gate('rtpCapabilities'); return router.rtpCapabilities; },
        async createTransport(direction: 'send' | 'recv') {
          await gate('createTransport');
          const t = await router.createWebRtcTransport({ listenInfos: [{ protocol: 'udp', ip: '127.0.0.1' }] });
          transports.set(t.id, t);
          directions.push(direction);
          return { id: t.id, iceParameters: t.iceParameters, iceCandidates: t.iceCandidates, dtlsParameters: t.dtlsParameters };
        },
        async connectTransport(id: string, dtlsParameters: unknown) {
          await gate('connectTransport');
          await transport(id).connect({ dtlsParameters: dtlsParameters as mediasoup.types.DtlsParameters });
        },
        async produce(id: string, kind: string, rtpParameters: unknown) {
          await gate('produce');
          if (knobs.refuseVideo && kind === 'video') throw new Error('Audio only');
          const producer = await transport(id).produce({ kind: kind as mediasoup.types.MediaKind, rtpParameters: rtpParameters as mediasoup.types.RtpParameters });
          producers.push(producer);
          return { id: producer.id };
        },
        async consume(id: string, producerId: string, rtpCapabilities: unknown) {
          await gate('consume');
          const c = await transport(id).consume({ producerId, rtpCapabilities: rtpCapabilities as mediasoup.types.RtpCapabilities, paused: true });
          consumers.push(c);
          return { id: c.id, producerId, kind: c.kind, rtpParameters: knobs.badConsume ? {} : c.rtpParameters };
        },
        async resumeConsumer(id: string) { await gate('resumeConsumer'); await consumers.find((c) => c.id === id)!.resume(); },
        async closeConsumer(id: string) { await gate('closeConsumer'); consumers.find((c) => c.id === id)?.close(); },
        close() { for (const t of transports.values()) t.close(); },
      };
    };
    type Room = ReturnType<typeof makeRoom>;

    /**
     * A WhatsApp page whose CALL1 rings (a video call with `video`), with the bridge started on a room of its own through
     * the real wrapper, with video when `video`; always cleaned up.
     */
    const withBridge = async (
      opts: { knobs?: Knobs; before?: (p: any) => Promise<unknown>; video?: boolean },
      body: (b: { p: any; media: WebJsCallMedia; room: Room; handle: CallMediaHandle }) => Promise<void>,
    ) => {
      const p = await openPage();
      const media = new WebJsCallMedia(() => p, () => true, 'p1');
      const room = makeRoom(opts.knobs);
      let handle: CallMediaHandle | undefined;
      try {
        if (opts.video) await ring(p, 'CALL1', true);
        await opts.before?.(p);
        handle = await media.startCallMedia('CALL1', room, { video: opts.video });
        await body({ p, media, room, handle });
      } finally {
        await handle?.close().catch(() => undefined);
        room.close();
        await p.close();
      }
    };

    /** No backstop poll in this page: what the bridge does next is down to its own guards. */
    const holdPolls = (p: any) =>
      p.evaluate(() => {
        const w = window as any;
        const set = w.setInterval.bind(w);
        w.setInterval = (...args: any[]) => (w.__holdPolls ? 0 : set(...args));
        w.__holdPolls = true;
      });
    /** Whether the injected microphone, as WhatsApp captures it, carries sound within `ms`. */
    const heard = (p: any, ms: number) =>
      p.evaluate(async (wait: number) => {
        const f = (window as any).__fakeWa;
        for (const end = performance.now() + wait; performance.now() < end; ) {
          if (f.level() > 0.05) return true;
          await new Promise((r) => setTimeout(r, 25));
        }
        return false;
      }, ms);
    /** The loudest the injected microphone gets over `ms`, after `settleMs`: audio already in flight at a cut still plays out. */
    const micPeak = (p: any, ms: number, settleMs = 0) =>
      p.evaluate(async (wait: number, settle: number) => {
        const f = (window as any).__fakeWa;
        await new Promise((r) => setTimeout(r, settle));
        let peak = 0;
        for (const end = performance.now() + wait; performance.now() < end; ) {
          peak = Math.max(peak, f.level());
          await new Promise((r) => setTimeout(r, 20));
        }
        return peak;
      }, ms, settleMs);
    const hasBridge = (p: any) => p.evaluate(() => !!(window as any).__mwBridge);
    /** Waits up to `ms` for the page to let go of its bridge; whether it did. */
    const bridgeGone = async (p: any, ms: number) => {
      for (const end = Date.now() + ms; (await hasBridge(p)) && Date.now() < end; ) await sleep(50);
      return !(await hasBridge(p));
    };
    const trackPolls = (p: any) => p.evaluate(trackIntervals);
    const ring = (p: any, id: string, video = false) => p.evaluate((x: string, v: boolean) => (window as any).__fakeWa.ring(x, v), id, video);
    /** Records every capture of a canvas in the document, i.e. of WhatsApp Web's (ours never are); `captures` reads their states. */
    const watchCaptures = (p: any) =>
      p.evaluate(() => {
        const w = window as any;
        const captureStream = HTMLCanvasElement.prototype.captureStream;
        w.__captures = [];
        HTMLCanvasElement.prototype.captureStream = function (this: HTMLCanvasElement, frameRate?: number) {
          const s = captureStream.call(this, frameRate);
          if (this.isConnected) w.__captures.push(s.getVideoTracks()[0]);
          return s;
        };
      });
    const captures = (p: any): Promise<string[]> => p.evaluate(() => (window as any).__captures.map((t: MediaStreamTrack) => t.readyState));
    /** From here on, counts the caller video's replaceTrack calls (the poll's), and keeps why any rejected: callerVideoState shows them. */
    const watchVideoReplaces = (p: any) =>
      p.evaluate(() => {
        const w = window as any;
        const producer = w.__mwBridge.callerVideo;
        const replace = producer.replaceTrack.bind(producer);
        const r = (w.__videoReplaces = { calls: 0, resolved: 0, errors: [] as string[] });
        producer.replaceTrack = async (...args: any[]) => {
          r.calls++;
          try { await replace(...args); r.resolved++; } catch (e) { r.errors.push(String((e as Error)?.message ?? e)); throw e; }
        };
      });
    /**
     * The caller video on both sides, the message of a failed look at it: in the WhatsApp page the producer, its canvas and
     * its encoder; in the agent's page its video element, its decoder, and the colour its last look saw (agentSeesInPage),
     * with how it read it. Never throws (it runs on a passing look too).
     */
    const callerVideoState = async (p: any) => ({
      wa: await p
        .evaluate(async () => {
          const w = window as any;
          const b = w.__mwBridge;
          const producer = b?.callerVideo;
          const stats: any = {};
          if (producer && !producer.closed) {
            (await producer.getStats()).forEach((s: any) => {
              if (s.type === 'media-source') stats.sourceFps = s.framesPerSecond;
              if (s.type === 'outbound-rtp') {
                const { framesEncoded, framesPerSecond, frameWidth, frameHeight, keyFramesEncoded, qualityLimitationReason } = s;
                stats.outbound = { framesEncoded, framesPerSecond, frameWidth, frameHeight, keyFramesEncoded, qualityLimitationReason };
              }
            });
          }
          return {
            bridge: !!b,
            onFakeCanvas: b?.callerCanvas === w.__fakeWa.callerCanvas,
            callerCanvasConnected: b?.callerCanvas?.isConnected ?? null,
            track: producer?.track?.readyState ?? null,
            closed: producer?.closed ?? null,
            paused: producer?.paused ?? null,
            canvases: Array.from(document.querySelectorAll('canvas'), (c) => `${c.width}x${c.height}`),
            replaces: w.__videoReplaces ?? null,
            visibility: document.visibilityState,
            ...stats,
          };
        })
        .catch((e: Error) => e.message),
      agent: await agentPage
        .evaluate(async () => {
          const a = (window as any).__agent;
          const v: HTMLVideoElement = a.video;
          const track = (v.srcObject as MediaStream | null)?.getVideoTracks()[0];
          let inbound: any = null; // the consumer's, among the dead ones of earlier tests on the same transport
          (await a.recv.getStats()).forEach((s: any) => {
            if (s.type !== 'inbound-rtp' || s.trackIdentifier !== track?.id) return;
            const { framesReceived, framesDecoded, framesPerSecond, keyFramesDecoded, pliCount } = s;
            inbound = { framesReceived, framesDecoded, framesPerSecond, keyFramesDecoded, pliCount };
          });
          const { readyState, paused, videoWidth, videoHeight } = v;
          const look = (window as any).__lastLook ?? null;
          return { readyState, paused, videoWidth, videoHeight, totalVideoFrames: v.getVideoPlaybackQuality().totalVideoFrames, inbound, visibility: document.visibilityState, look };
        })
        .catch((e: Error) => e.message),
    });

    /**
     * Whether the agent sees `want` rather than any of `others`, the colours far apart. The video codec shifts a colour (on
     * Linux a saturated green comes out some 45 brighter in its green), so a follow is the nearest colour within a loose
     * bound, not one within the tight NEAR.
     */
    const agentSeesRather = async (want: number[], others: number[][]) => {
      const d = await agentSeesInPage(agentPage, want);
      const rgb: number[] | null = await agentPage.evaluate(() => (window as any).__lastLook?.rgb ?? null);
      if (!rgb) return false;
      const away = (c: number[]) => Math.hypot(rgb[0] - c[0], rgb[1] - c[1], rgb[2] - c[2]);
      return d < 2 * NEAR && others.every((c) => away(c) > 2 * d);
    };

    beforeAll(async () => {
      worker = await mediasoup.createWorker({ logLevel: 'warn' });
      router = await worker.createRouter({ mediaCodecs: CALL_MEDIA_CODECS });
      // The agent: a plain mediasoup-client peer in a page of its own, with a 660 Hz tone and a camera of AGENT_RGB.
      const room = makeRoom();
      agentPage = await browser.newPage();
      await agentPage.goto(url);
      await agentPage.exposeFunction('__agentSignal', async (op: string, json: string) => JSON.stringify((await runCallMediaSignal(room, op, JSON.parse(json))) ?? null));
      await agentPage.evaluate(mediasoupClientBundle());
      ({ agentProducerId, agentVideoProducerId } = await agentPage.evaluate(startTestAgentInPage, 660, AGENT_RGB));
    }, 30_000);

    afterAll(async () => {
      await agentPage?.close();
      worker?.close();
    });

    it('the agent reaches the injected microphone through the bridge, and the caller side attaches', async () => {
      await withBridge({}, async ({ p, media, handle }) => {
        await media.answer('CALL1'); // the fake caller plays from the accept
        expect(await handle.attachCaller()).toEqual({ via: 'destination', freshCandidates: 1, fallback: false });
        await handle.connectAgent(agentProducerId);
        expect(await heard(p, 5000)).toBe(true);
        await handle.disconnectAgent();
        expect(await micPeak(p, 400, 300)).toBeLessThan(0.01); // off the microphone by disconnecting, not by gain
      });
    });

    it('the bridge ends with its call: everything it held in the page is released within a second, the agent is off the microphone', async () => {
      await withBridge({ before: trackPolls }, async ({ p, media, handle }) => {
        await media.answer('CALL1');
        await handle.attachCaller();
        await handle.connectAgent(agentProducerId);
        expect(await heard(p, 5000)).toBe(true);
        expect(await liveIntervals(p)).toBe(1); // the backstop poll
        await p.evaluate(() => { (window as any).__held = (window as any).__mwBridge; });
        await ring(p, 'CALL2'); // CALL1 is over: the next call rings
        expect(await bridgeGone(p, 1500)).toBe(true);
        expect(await p.evaluate(() => { const b = (window as any).__held; return { send: b.send.closed, recv: b.recv.closed, agent: b.agent }; })).toEqual({ send: true, recv: true, agent: null });
        expect(await liveIntervals(p)).toBe(0); // the poll ended with the bridge
        expect(await micPeak(p, 400, 300)).toBeLessThan(0.01); // and the microphone carries nothing of CALL1's agent
      });
    });

    it('the engine slot stays held after the page let go, until the coordinator closes', async () => {
      await withBridge({}, async ({ p, media, handle }) => {
        await ring(p, 'CALL2');
        expect(await bridgeGone(p, 1500)).toBe(true);
        const next = makeRoom();
        try {
          await expect(media.startCallMedia('CALL2', next)).rejects.toThrow('Media bridge already running');
          await handle.close(); // nothing left to close in the page; frees the slot
          await (await media.startCallMedia('CALL2', next)).close();
        } finally {
          next.close();
        }
      });
    });

    it('close() clears the poll', async () => {
      await withBridge({ before: trackPolls }, async ({ p, handle }) => {
        expect(await liveIntervals(p)).toBe(1);
        await handle.close();
        expect(await liveIntervals(p)).toBe(0);
        expect(await hasBridge(p)).toBe(false);
      });
    });

    it.each([
      ['the patch reports the call ended (it clears _multiwaCallId)', (p: any) => p.evaluate(() => { (window as any)._multiwaCallId = null; })],
      ['the call state cannot be read', (p: any) => p.evaluate(() => { (window as any).require = () => { throw new Error('module registry gone'); }; })],
    ])('the bridge also ends when %s', async (_when, end) => {
      await withBridge({}, async ({ p }) => {
        await sleep(600); // several polls: a live call keeps its bridge
        expect(await hasBridge(p)).toBe(true);
        await end(p);
        expect(await bridgeGone(p, 1500)).toBe(true);
      });
    });

    it('a call the patch never tracked is not ended by the unset id, and one poll that finds the call gone does not end the bridge', async () => {
      await withBridge({ before: (p) => p.evaluate(() => { delete (window as any)._multiwaCallId; }) }, async ({ p }) => {
        await sleep(1000); // several polls, with the id unset
        expect(await hasBridge(p)).toBe(true); // judged by the call-id guard alone
        // WhatsApp's active call reads empty ONCE, for exactly one poll: the getter puts the call back on its first read
        await p.evaluate(() => {
          const CC = (window as any).require('WAWebCallCollection');
          const call = CC.activeCall;
          Object.defineProperty(CC, 'activeCall', {
            configurable: true,
            get() { Object.defineProperty(CC, 'activeCall', { value: call, writable: true, configurable: true, enumerable: true }); return null; },
          });
        });
        await sleep(1000);
        expect(await p.evaluate(() => 'value' in Object.getOwnPropertyDescriptor((window as any).require('WAWebCallCollection'), 'activeCall')!)).toBe(true); // a poll did read the empty call...
        expect(await hasBridge(p)).toBe(true); // ...and the bridge went on
        await ring(p, 'CALL2'); // now the slot changes for good
        expect(await bridgeGone(p, 1500)).toBe(true);
      });
    });

    it('attach and connect refuse a call that is over, also when the next call has taken its place', async () => {
      await withBridge({ before: holdPolls }, async ({ p, media, room, handle }) => {
        await media.answer('CALL1');
        await ring(p, 'CALL2'); // CALL1 is over; CALL2 is the active call
        await expect(handle.attachCaller()).rejects.toThrow('Call is not the active call');
        await expect(handle.connectAgent(agentProducerId)).rejects.toThrow('Call is not the active call');
        expect(room.ops).not.toContain('consume'); // refused before the room was asked for anything
        expect(await micPeak(p, 500)).toBeLessThan(0.01); // CALL2's microphone carries no agent
      });
    });

    it('an attach on a call that is over is refused at once, not after the wait for a caller tap', async () => {
      await withBridge({ before: holdPolls }, async ({ p, handle }) => {
        await ring(p, 'CALL2'); // CALL1 is over, and there is no caller audio to wait for
        const t0 = Date.now();
        await expect(handle.attachCaller()).rejects.toThrow('Call is not the active call');
        expect(Date.now() - t0).toBeLessThan(2000); // callerTap would wait 5 s for a tap
      });
    });

    it('an attach whose call ends while it waits for the caller tap leaves the caller on silence', async () => {
      await withBridge({ before: holdPolls }, async ({ p, handle }) => {
        // no playback yet: callerTap waits for one, and the call ends meanwhile
        await p.evaluate(() => {
          const w = window as any;
          const b = w.__mwBridge;
          w.__replaced = 0;
          const replace = b.caller.replaceTrack.bind(b.caller);
          b.caller.replaceTrack = (...args: any[]) => { w.__replaced++; return replace(...args); };
        });
        const attaching = handle.attachCaller().then(() => 'attached', (e: Error) => e.message);
        await sleep(300);
        await ring(p, 'CALL2');
        await p.evaluate(() => { (window as any).__fakeWa.play('destination'); }); // a tap turns up all the same
        expect(await attaching).toBe('Call is not the active call');
        expect(await p.evaluate(() => (window as any).__replaced)).toBe(0);
      });
    });

    it.each([
      ['creates the consumer', 'consume'],
      ['resumes it', 'resumeConsumer'],
    ] as [string, Op][])('a connect whose call ends while the room %s is rolled back: no agent, the room consumer closed', async (_when, busyOp) => {
      await withBridge({ knobs: { delay: { [busyOp]: 600 } }, before: holdPolls }, async ({ p, media, room, handle }) => {
        await media.answer('CALL1');
        await handle.attachCaller();
        const connecting = handle.connectAgent(agentProducerId).then(() => 'connected', (e: Error) => e.message);
        await vi.waitFor(() => expect(room.ops).toContain(busyOp), { timeout: 10_000 }); // the room has the operation, and keeps it for 600 ms
        await ring(p, 'CALL2'); // the call ends while the room is still busy with it
        expect(await connecting).toBe('Call is not the active call');
        expect(room.consumers.map((c) => c.closed)).toEqual([true]);
        expect(await p.evaluate(() => (window as any).__mwBridge.agent)).toBeNull();
        expect(await micPeak(p, 500, 300)).toBeLessThan(0.01);
      });
    });

    it('a connect whose call ends while mediasoup-client sets the consumer up is refused before the agent is resumed', async () => {
      await withBridge({ before: holdPolls }, async ({ p, media, room, handle }) => {
        await media.answer('CALL1');
        await handle.attachCaller();
        // mediasoup-client takes a moment to set a consumer up: hold it there, end the call, then let it finish
        await p.evaluate(() => {
          const w = window as any;
          const recv = w.__mwBridge.recv;
          const consume = recv.consume.bind(recv);
          recv.consume = async (options: unknown) => {
            const consumer = await consume(options);
            await new Promise<void>((resolve) => { w.__releaseConsume = resolve; });
            return consumer;
          };
        });
        const connecting = handle.connectAgent(agentProducerId).then(() => 'connected', (e: Error) => e.message);
        while (!(await p.evaluate(() => !!(window as any).__releaseConsume))) await sleep(20);
        await ring(p, 'CALL2');
        await p.evaluate(() => (window as any).__releaseConsume());
        expect(await connecting).toBe('Call is not the active call');
        expect(room.ops).not.toContain('resumeConsumer'); // the agent was never resumed into CALL2's microphone, not even briefly
        expect(room.consumers.map((c) => c.closed)).toEqual([true]);
      });
    });

    it('a connect whose resume fails is rolled back: no agent kept, the room consumer closed, and the retry connects', async () => {
      const audits = (p: any) =>
        p.evaluate(() => {
          const w = window as any;
          const A = w.Audio;
          w.__audios = [];
          w.Audio = function (...args: any[]) { const el = new A(...args); w.__audios.push(el); return el; };
        });
      // What the page itself holds for the agent: mediasoup-client's consumers (the room's are `room.consumers`), and how
      // often each agent source node was disconnected.
      const watchAgent = (p: any) =>
        p.evaluate(() => {
          const w = window as any;
          w.__watch = { consumers: [] as any[], sources: [] as { disconnects: number }[] };
          const recv = w.__mwBridge.recv;
          const consume = recv.consume.bind(recv);
          recv.consume = async (options: unknown) => { const c = await consume(options); w.__watch.consumers.push(c); return c; };
          const ctx = w.__mwCall.ctx;
          const createSource = ctx.createMediaStreamSource.bind(ctx);
          ctx.createMediaStreamSource = (stream: MediaStream) => {
            const source = createSource(stream);
            const seen = { disconnects: 0 };
            const disconnect = source.disconnect.bind(source);
            source.disconnect = (...args: unknown[]) => { seen.disconnects++; return disconnect(...args); };
            w.__watch.sources.push(seen);
            return source;
          };
        });
      await withBridge({ knobs: { failOnce: { resumeConsumer: true } }, before: audits }, async ({ p, media, room, handle }) => {
        await media.answer('CALL1');
        await handle.attachCaller();
        await watchAgent(p);
        await expect(handle.connectAgent(agentProducerId)).rejects.toThrow('resumeConsumer refused');
        expect(await p.evaluate(() => (window as any).__mwBridge.agent)).toBeNull();
        expect(await p.evaluate(() => (window as any).__audios.map((a: HTMLAudioElement) => a.srcObject))).toEqual([null]); // the keep-alive let go of its stream
        expect(await p.evaluate(() => (window as any).__watch.sources.map((s: { disconnects: number }) => s.disconnects > 0))).toEqual([true]); // the source node left the microphone
        expect(await p.evaluate(() => (window as any).__watch.consumers.map((c: any) => c.closed))).toEqual([true]); // mediasoup-client's consumer is closed, not only the room's
        expect(room.consumers.map((c) => c.closed)).toEqual([true]);
        await handle.connectAgent(agentProducerId); // not "Agent already connected"
        expect(await heard(p, 5000)).toBe(true);
      });
    });

    it('a consume mediasoup-client cannot use leaves no consumer behind in the room', async () => {
      await withBridge({ knobs: { badConsume: true } }, async ({ room, handle }) => {
        await expect(handle.connectAgent(agentProducerId)).rejects.toThrow();
        expect(room.consumers.map((c) => c.closed)).toEqual([true]);
      });
    });

    it('connecting the agent wakes a suspended microphone context', async () => {
      await withBridge({}, async ({ p, media, handle }) => {
        await media.answer('CALL1');
        await handle.attachCaller();
        await p.evaluate(() => (window as any).__mwCall.ctx.suspend());
        await handle.connectAgent(agentProducerId);
        expect(await heard(p, 5000)).toBe(true);
      });
    });

    it("attaching the caller never writes to WhatsApp Web's own track", async () => {
      await withBridge({}, async ({ p, media, handle }) => {
        // the caller's playback track, as WhatsApp Web owns it; `enabled` is read, or set when given
        const track = (enabled?: boolean) =>
          p.evaluate((x?: boolean) => {
            const t = (window as any).__fakeWa.playbacks[0].el.srcObject.getAudioTracks()[0];
            if (x !== undefined) t.enabled = x;
            return t.enabled;
          }, enabled);
        await p.evaluate(() => { (window as any).__fakeWa.playbackVia = 'element'; }); // WhatsApp plays the caller through an <audio> element
        await media.answer('CALL1');
        await track(false); // WhatsApp Web has muted its own track
        expect((await handle.attachCaller()).via).toBe('element');
        expect(await track()).toBe(false); // ours leaves it so
      });
    });

    it('closeCallMedia while the start is still loading: the start rejects, nothing is left in the page, the next start is not blocked', async () => {
      const p = await openPage();
      const media = new WebJsCallMedia(() => p, () => true, 'p1');
      const rooms = [makeRoom(), makeRoom()];
      try {
        const start = media.startCallMedia('CALL1', rooms[0]).then(() => 'started', (e: Error) => e.message);
        await media.closeCallMedia('CALL1'); // the coordinator's deadline, before the page even loaded mediasoup-client
        // the binding no longer serves the closed slot, so the page start fails at its first signal (or, in the instant after
        // its last signal, the wrapper closes it: "Media bridge closed"); it never resolves with a handle
        expect(await start).toMatch(/^(No media bridge for this call|Media bridge closed)$/);
        expect(await hasBridge(p)).toBe(false);
        await (await media.startCallMedia('CALL1', rooms[1])).close(); // a retry, on a new room
      } finally {
        rooms.forEach((r) => r.close());
        await p.close();
      }
    });

    it('a start whose room is slow and that the coordinator gave up on ends without a bridge, and does not block the next one', async () => {
      const p = await openPage();
      const media = new WebJsCallMedia(() => p, () => true, 'p1');
      const slow = makeRoom({ delay: { produce: 1500 } });
      const next = makeRoom();
      try {
        const start = media.startCallMedia('CALL1', slow).then(() => 'started', (e: Error) => e.message);
        await sleep(600); // the coordinator's deadline fires while the room still produces
        slow.close(); // it closes its room...
        await media.closeCallMedia('CALL1'); // ...and tears the engine down
        expect(await start).not.toBe('started');
        expect(await hasBridge(p)).toBe(false);
        await (await media.startCallMedia('CALL1', next)).close(); // not "Media bridge already running"
      } finally {
        slow.close();
        next.close();
        await p.close();
      }
    });

    it.each([
      ['answers the capabilities late', 'rtpCapabilities'],
      ['creates its first transport late', 'createTransport'],
    ] as [string, Op][])('a start the coordinator gave up on never signals into the retry of the same call, when its room %s', async (_when, slowOp) => {
      const p = await openPage();
      const media = new WebJsCallMedia(() => p, () => true, 'p1');
      const slow = makeRoom({ delay: { [slowOp]: 800 } });
      const retry = makeRoom();
      try {
        const abandoned = media.startCallMedia('CALL1', slow).then(() => 'started', (e: Error) => e.message);
        await vi.waitFor(() => expect(slow.ops).toContain(slowOp), { timeout: 10_000 }); // the old start waits for its room
        await media.closeCallMedia('CALL1'); // the coordinator's deadline fired...
        slow.close();
        const handle = await media.startCallMedia('CALL1', retry); // ...and it tries the call again, on a new room
        const outcome = await abandoned; // the old start ends once its room answered, and signals nothing more
        expect(retry.directions).toEqual(['send', 'recv']); // the retry's own two transports, none of the old start's
        expect(retry.producers).toHaveLength(1);
        expect(retry.ops).toEqual(['rtpCapabilities', 'createTransport', 'createTransport', 'connectTransport', 'produce']);
        expect(outcome).toBe('Media bridge closed');
        expect(await hasBridge(p)).toBe(true); // the retry's bridge is the page's
        await handle.close();
      } finally {
        slow.close();
        retry.close();
        await p.close();
      }
    });

    it('a disconnect issued while a connect is pending runs after it: the agent ends up off the microphone', async () => {
      await withBridge({ knobs: { delay: { consume: 800 } } }, async ({ p, media, handle }) => {
        await media.answer('CALL1');
        await handle.attachCaller();
        const connecting = handle.connectAgent(agentProducerId);
        await sleep(150);
        await handle.disconnectAgent(); // it used to return early, and the connect then put the agent on the microphone
        await connecting;
        expect(await p.evaluate(() => (window as any).__mwBridge.agent)).toBeNull();
        expect(await micPeak(p, 500, 300)).toBeLessThan(0.01);
      });
    });

    it('a disconnect issued while an attach waits for the caller tap does not wait for it: the agent is off the microphone at once', async () => {
      await withBridge({}, async ({ p, media, handle }) => {
        await p.evaluate(() => { (window as any).__fakeWa.autoPlayback = false; }); // no caller audio yet: the attach waits for a tap, up to 5 s
        await media.answer('CALL1');
        await handle.connectAgent(agentProducerId);
        expect(await heard(p, 5000)).toBe(true);
        let attachEnded = false;
        void handle.attachCaller().then(() => { attachEnded = true; }, () => { attachEnded = true; });
        await handle.disconnectAgent();
        expect(attachEnded).toBe(false); // the attach is still waiting for its tap
        expect(await micPeak(p, 400, 300)).toBeLessThan(0.01);
      });
    });

    it('the page sees no Node stack from either binding', async () => {
      await withBridge({}, async ({ p, media }) => {
        await media.preparePage(); // binds the recording binding too
        const stacks = await p.evaluate(async () => {
          const w = window as any;
          const stackOf = (call: () => Promise<unknown>) => call().then(() => 'resolved', (e: Error) => e.stack);
          return [await stackOf(() => w.__mwBridgeSignal('NOPE', 'rtpCapabilities', '{}')), await stackOf(() => w.__mwRecordingChunk('CALL0', btoa('x')))];
        });
        expect(stacks).toEqual(['No media bridge for this call', 'No recording in progress']);
      });
    });

    it('refuses to start without our hooks, with a message instead of a TypeError', async () => {
      const p = await openPage();
      try {
        await p.evaluate(() => { delete (window as any).__mwCall; });
        await expect(p.evaluate(callMediaBridge.startBridgeInPage, 'CALL1')).rejects.toThrow('Call media hooks missing');
      } finally {
        await p.close();
      }
    });

    it("a video bridge produces the caller's video too, black until attached; a voice bridge produces none", async () => {
      await withBridge({ video: true }, async ({ room, handle }) => {
        expect(room.producers.map((p) => p.kind)).toEqual(['audio', 'video']);
        expect(handle.callerVideoProducerId).toBe(room.producers[1].id);
        // an agent that consumes it before the attach gets frames all the same: black ones
        await agentPage.evaluate(seeCallerVideoInPage, handle.callerVideoProducerId);
        expect(await until(async () => (await agentSeesInPage(agentPage, BLACK_RGB)) < NEAR, 5_000)).toBe(true);
      });
      await withBridge({}, async ({ room, handle }) => {
        expect(room.producers.map((p) => p.kind)).toEqual(['audio']);
        expect(handle.callerVideoProducerId).toBeNull();
      });
    });

    it('a video the room refuses leaves a voice bridge: the engine says why, once, and the voice works as always', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        await withBridge({ video: true, knobs: { refuseVideo: true } }, async ({ p, media, handle }) => {
          expect(handle.callerVideoProducerId).toBeNull();
          expect(warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('no video'))).toEqual([
            '[WhatsApp-WebJS] Call CALL1 for profile p1: no video, the call goes on as voice: Audio only',
          ]);
          await media.answer('CALL1', { video: true });
          expect(await handle.attachCaller()).toEqual({ via: 'destination', freshCandidates: 1, fallback: false });
          await handle.connectAgent(agentProducerId);
          expect(await heard(p, 5000)).toBe(true);
        });
      } finally {
        warn.mockRestore();
      }
    });

    it("the agent sees the caller once the caller's video is attached: WhatsApp Web's largest canvas, kept while it lasts, followed when it is replaced", async () => {
      await withBridge({ video: true }, async ({ p, media, handle }) => {
        // a smaller canvas of the page's own (a sticker, say) is not the caller
        await p.evaluate(() => {
          const c = document.createElement('canvas');
          c.width = 200;
          c.height = 150;
          c.getContext('2d')!.fillRect(0, 0, 200, 150);
          document.body.appendChild(c);
        });
        await agentPage.evaluate(seeCallerVideoInPage, handle.callerVideoProducerId);
        await media.answer('CALL1', { video: true });
        expect(await handle.attachCallerVideo()).toEqual({ width: 382, height: 344 });
        await watchVideoReplaces(p);
        expect(await until(async () => (await agentSeesInPage(agentPage, CALLER_RGB)) < NEAR, 10_000)).toBe(true);
        // a larger canvas that turns up mid-call (a picture opened in a chat, say) while the caller's is still there is not
        // the caller either: over 2.5 s, at least two of the poll's looks, the agent sees only the caller
        await p.evaluate(() => {
          const c = document.createElement('canvas');
          c.width = 640;
          c.height = 480;
          const g = c.getContext('2d')!;
          g.fillStyle = 'rgb(200,200,200)';
          (window as any).__picture = { c, timer: setInterval(() => g.fillRect(0, 0, 640, 480), 66) };
          document.body.appendChild(c);
        });
        let farthest = 0;
        for (const end = Date.now() + 2_500; Date.now() < end; ) {
          farthest = Math.max(farthest, await agentSeesInPage(agentPage, CALLER_RGB));
          await sleep(100);
        }
        expect(farthest).toBeLessThan(NEAR);
        await p.evaluate(() => { const pic = (window as any).__picture; clearInterval(pic.timer); pic.c.remove(); });
        // WhatsApp Web replaces its canvas mid-call: within the poll's second, the agent sees the new one
        await p.evaluate(() => { const f = (window as any).__fakeWa; f.callerColour = [40, 200, 40]; f.showCaller(); });
        expect(await until(() => agentSeesRather([40, 200, 40], [CALLER_RGB]), 10_000), JSON.stringify(await callerVideoState(p))).toBe(true);
      });
    });

    it('a call view that goes for a moment and comes back on a new canvas: the agent follows it, never to a canvas that was there at the attach', async () => {
      await withBridge({ video: true }, async ({ p, media, handle }) => {
        // a canvas of the page's own, large enough for a video but smaller than the caller's (a picture in the chat, say),
        // there before the attach and drawn all along
        await p.evaluate(() => {
          const c = document.createElement('canvas');
          c.width = 320;
          c.height = 240;
          const g = c.getContext('2d')!;
          g.fillStyle = 'rgb(200,200,200)';
          setInterval(() => g.fillRect(0, 0, 320, 240), 66);
          document.body.appendChild(c);
        });
        await agentPage.evaluate(seeCallerVideoInPage, handle.callerVideoProducerId);
        await media.answer('CALL1', { video: true });
        expect(await handle.attachCallerVideo()).toEqual({ width: 382, height: 344 });
        await watchVideoReplaces(p);
        expect(await until(async () => (await agentSeesInPage(agentPage, CALLER_RGB)) < NEAR, 10_000)).toBe(true);
        // the call view goes: over 2.5 s, at least two of the poll's looks, the picture is the only canvas left, and the
        // agent never sees it
        await p.evaluate(() => (window as any).__fakeWa.callerCanvas.remove());
        let nearest = 255;
        for (const end = Date.now() + 2_500; Date.now() < end; ) {
          nearest = Math.min(nearest, await agentSeesInPage(agentPage, [200, 200, 200]));
          await sleep(100);
        }
        expect(nearest).toBeGreaterThanOrEqual(NEAR);
        // it comes back on a new canvas: the agent sees the caller there
        await p.evaluate(() => { const f = (window as any).__fakeWa; f.callerColour = [40, 200, 40]; f.showCaller(); });
        expect(await until(() => agentSeesRather([40, 200, 40], [CALLER_RGB, [200, 200, 200]]), 10_000), JSON.stringify(await callerVideoState(p))).toBe(true);
      });
    });

    it('a caller whose video never shows: the attach rejects after its wait, the caller video stays black, and the voice goes on', async () => {
      await withBridge({ video: true, before: (p) => p.evaluate(() => { (window as any).__fakeWa.drawsCaller = false; }) }, async ({ p, media, handle }) => {
        // a canvas of the page's own with the area of 160×120 but narrower (a strip, say) is no caller either
        await p.evaluate(() => {
          const c = document.createElement('canvas');
          c.width = 100;
          c.height = 200;
          document.body.appendChild(c);
        });
        await media.answer('CALL1', { video: true });
        await expect(handle.attachCallerVideo()).rejects.toThrow('No caller video');
        // an agent that consumes only now still gets frames: black ones
        await agentPage.evaluate(seeCallerVideoInPage, handle.callerVideoProducerId);
        expect(await until(async () => (await agentSeesInPage(agentPage, BLACK_RGB)) < NEAR, 5_000)).toBe(true);
        expect(await handle.attachCaller()).toEqual({ via: 'destination', freshCandidates: 1, fallback: false });
        await handle.connectAgent(agentProducerId);
        expect(await heard(p, 5000)).toBe(true);
        expect(await hasBridge(p)).toBe(true);
      });
    });

    it('the video steps refuse a voice bridge, and a call that is over', async () => {
      await withBridge({}, async ({ handle }) => {
        await expect(handle.attachCallerVideo()).rejects.toThrow('No video on this call');
        await expect(handle.connectAgentVideo(agentVideoProducerId)).rejects.toThrow('No video on this call');
        await expect(handle.setCameraMuted(false)).rejects.toThrow('No video on this call');
      });
      await withBridge({ video: true, before: holdPolls }, async ({ p, media, room, handle }) => {
        await media.answer('CALL1', { video: true });
        await ring(p, 'CALL2'); // CALL1 is over; CALL2 is the active call
        await expect(handle.attachCallerVideo()).rejects.toThrow('Call is not the active call');
        await expect(handle.connectAgentVideo(agentVideoProducerId)).rejects.toThrow('Call is not the active call');
        expect(room.ops).not.toContain('consume'); // refused before the room was asked for anything
      });
    });

    it("close() clears the caller video's poll with the bridge's own", async () => {
      await withBridge({ video: true, before: trackPolls }, async ({ p, media, handle }) => {
        await media.answer('CALL1', { video: true });
        await handle.attachCallerVideo();
        // the bridge's poll, the caller video's, the fake caller's painter, the injected camera's redraw
        expect(await liveIntervals(p)).toBe(4);
        await handle.close();
        expect(await liveIntervals(p)).toBe(2); // the fake's painter, and the camera's redraw, which lasts as long as WhatsApp Web's camera
      });
    });

    it("the agent's video reaches WhatsApp Web's camera only while connected: black before, the agent after, black again", async () => {
      await withBridge({ video: true }, async ({ p, media, handle }) => {
        await media.answer('CALL1', { video: true });
        expect(await until(async () => (await cameraCarriesInPage(p, BLACK_RGB)) < NEAR, 5_000)).toBe(true);
        await handle.connectAgentVideo(agentVideoProducerId);
        expect(await until(async () => (await cameraCarriesInPage(p, AGENT_RGB)) < NEAR, 10_000)).toBe(true);
        await handle.disconnectAgentVideo();
        expect(await until(async () => (await cameraCarriesInPage(p, BLACK_RGB)) < NEAR, 5_000)).toBe(true);
        await handle.disconnectAgentVideo(); // nothing connected: nothing to do
      });
    });

    it("a camera connect while the agent's video is connected is refused before the room is asked, and the agent stays on the camera", async () => {
      await withBridge({ video: true }, async ({ p, media, room, handle }) => {
        await media.answer('CALL1', { video: true });
        await handle.connectAgentVideo(agentVideoProducerId);
        await expect(handle.connectAgentVideo(agentVideoProducerId)).rejects.toThrow('Agent video already connected');
        expect(room.ops.filter((op) => op === 'consume')).toHaveLength(1);
        expect(await until(async () => (await cameraCarriesInPage(p, AGENT_RGB)) < NEAR, 10_000)).toBe(true);
        await handle.disconnectAgentVideo();
        await handle.connectAgentVideo(agentVideoProducerId); // once disconnected, it connects again
        expect(room.consumers.map((c) => [c.kind, c.closed])).toEqual([['video', true], ['video', false]]);
      });
    });

    it('a camera connect whose resume fails is rolled back, the retry connects, and the voice is untouched', async () => {
      await withBridge({ video: true, knobs: { failOnce: { resumeConsumer: true } } }, async ({ p, media, room, handle }) => {
        await media.answer('CALL1', { video: true });
        await expect(handle.connectAgentVideo(agentVideoProducerId)).rejects.toThrow('resumeConsumer refused');
        expect(await p.evaluate(() => ({ agentVideo: (window as any).__mwBridge.agentVideo, source: (window as any).__mwCall.camera.source }))).toEqual({
          agentVideo: null,
          source: null,
        });
        expect(room.consumers.map((c) => [c.kind, c.closed])).toEqual([['video', true]]);
        await handle.connectAgent(agentProducerId);
        expect(await heard(p, 5000)).toBe(true);
        await handle.connectAgentVideo(agentVideoProducerId); // not "Agent video already connected"
        expect(await until(async () => (await cameraCarriesInPage(p, AGENT_RGB)) < NEAR, 10_000)).toBe(true);
      });
    });

    it("the next call's camera never starts on the last call's agent: its first frame is black", async () => {
      await withBridge({ video: true }, async ({ p, media, handle }) => {
        await media.answer('CALL1', { video: true });
        await handle.connectAgentVideo(agentVideoProducerId);
        expect(await until(async () => (await cameraCarriesInPage(p, AGENT_RGB)) < NEAR, 10_000)).toBe(true);
        await ring(p, 'CALL2', true); // CALL1 is over, its camera stopped by WhatsApp Web: the next video call rings
        expect(await bridgeGone(p, 1500)).toBe(true);
        // Chrome starts a fresh clone on the canvas's last frame, before any redraw: read that very frame
        const first = await p.evaluate(async () => {
          // Only a frame read off the track itself is the very first one. The standard has MediaStreamTrackProcessor in
          // workers only; Chromium still has it on window, and a Chromium without it must fail with a readable message.
          const Processor = (window as any).MediaStreamTrackProcessor;
          if (typeof Processor !== 'function') {
            throw new Error('This test needs MediaStreamTrackProcessor on window (Chromium 94 or later) to read the first camera frame');
          }
          const track = (await navigator.mediaDevices.getUserMedia({ video: true })).getVideoTracks()[0];
          const { value: frame } = await Promise.race([
            new Processor({ track }).readable.getReader().read(),
            new Promise<never>((_, reject) => setTimeout(() => reject(new Error('No camera frame within 2 s')), 2000)), // fails fast, not at the test's timeout
          ]);
          const c = document.createElement('canvas');
          const g = c.getContext('2d', { willReadFrequently: true })!;
          g.drawImage(frame, 0, 0, 1, 1); // its mean colour, near enough for a flat picture
          frame.close();
          track.stop();
          return Array.from(g.getImageData(0, 0, 1, 1).data.slice(0, 3));
        });
        expect(Math.max(...first.map((v: number, k: number) => Math.abs(v - BLACK_RGB[k])))).toBeLessThan(NEAR);
      });
    });

    it("the bridge ends with its call: the agent's video leaves the camera, and the call's video polls go with it", async () => {
      await withBridge({ video: true, before: trackPolls }, async ({ p, media, handle }) => {
        await media.answer('CALL1', { video: true });
        await handle.attachCallerVideo();
        await handle.connectAgentVideo(agentVideoProducerId);
        // Twice the other cases' wait: this one alone decodes the caller's video and the agent's at once, and on a busy
        // CI runner the agent's first frames once took longer than 10 s to reach the camera.
        expect(await until(async () => (await cameraCarriesInPage(p, AGENT_RGB)) < NEAR, 20_000)).toBe(true);
        await p.evaluate(() => { (window as any).__held = (window as any).__mwBridge; });
        await ring(p, 'CALL2'); // CALL1 is over: the next call rings
        expect(await bridgeGone(p, 1500)).toBe(true);
        expect(
          await p.evaluate(() => {
            const b = (window as any).__held;
            return { agentVideo: b.agentVideo, callerVideo: b.callerVideo.closed, camera: (window as any).__mwCall.camera.source };
          }),
        ).toEqual({ agentVideo: null, callerVideo: true, camera: null });
        // none left: the bridge's poll and the caller video's, the fake's painter, and the camera's redraw, as WhatsApp
        // Web stopped its camera with the call
        expect(await until(async () => (await liveIntervals(p)) === 0, 1000)).toBe(true);
      });
    });

    it("switches the camera with WhatsApp Web's own video mute, for its call only, and within its deadline", async () => {
      await withBridge({ video: true, before: holdPolls }, async ({ p, media, handle }) => {
        await media.answer('CALL1', { video: true });
        await handle.setCameraMuted(false);
        await handle.setCameraMuted(true);
        expect(await p.evaluate(() => (window as any).__fakeWa.videoMutes)).toEqual([false, true]);
        // a voip stack that never answers: refused at the deadline, and nothing switches after it
        await p.evaluate(() => { (window as any).__fakeWa.hangStack = true; });
        await expect(p.evaluate(callMediaBridge.setCameraMutedInPage, 'CALL1', false, 300)).rejects.toThrow('The camera did not switch in time');
        await p.evaluate(() => { const f = (window as any).__fakeWa; f.hangStack = false; f.releaseStack(); });
        await sleep(200);
        expect(await p.evaluate(() => (window as any).__fakeWa.videoMutes)).toEqual([false, true]);
        // a WhatsApp Web without the camera mute
        await p.evaluate(async () => { delete (await (window as any).require('WAWebVoipStackInterface').getVoipStackInterface()).setCallVideoMute; });
        await expect(handle.setCameraMuted(false)).rejects.toThrow('WhatsApp Web has no camera mute');
        // a call that is over
        await ring(p, 'CALL2');
        await expect(handle.setCameraMuted(true)).rejects.toThrow('Call is not the active call');
      });
    });

    it("a video call's recording has both pictures: the caller full frame, the agent in a corner while the camera is on; it gets its length", async () => {
      const got: Buffer[] = [];
      let recordedMs = 0;
      await withBridge({ video: true }, async ({ media, handle }) => {
        await media.answer('CALL1', { video: true });
        await handle.attachCallerVideo();
        await media.startRecording('CALL1', (chunk) => got.push(chunk), { video: true });
        await sleep(1500); // the camera off: the caller's picture fills the corner too
        await handle.connectAgentVideo(agentVideoProducerId);
        await handle.setCameraMuted(false);
        await sleep(2500);
        recordedMs = (await media.stopRecording('CALL1')).durationMs;
      });
      // Chrome writes some of a recording's blocks in BlockGroups once it has video: its length is still written in.
      const dir = mkdtempSync(join(tmpdir(), 'video-recording-'));
      try {
        writeFileSync(join(dir, 'in.webm'), Buffer.concat(got));
        const finalized = await finalizeWebm(join(dir, 'in.webm'), join(dir, 'out.webm'));
        expect(finalized).toMatchObject({ rewritten: true, audio: true });
        expect(Math.abs(finalized.durationMs - recordedMs)).toBeLessThan(1000);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
      const seen: Awaited<ReturnType<typeof recordedPicturesInPage>> = await agentPage.evaluate(recordedPicturesInPage, Buffer.concat(got).toString('base64'));
      expect([seen.width, seen.height]).toEqual([640, 480]);
      const palette = [CALLER_RGB, AGENT_RGB, BLACK_RGB];
      const centre = seen.centre.map((rgb) => nearestOf(rgb, palette));
      const corner = seen.corner.map((rgb) => nearestOf(rgb, palette));
      expect(centre.filter((i) => i === 0).length, JSON.stringify(seen.centre)).toBeGreaterThan(centre.length / 2); // the caller, all along
      expect(centre).not.toContain(1); // the agent is never full frame
      expect(corner.indexOf(0), JSON.stringify(seen.corner)).toBeGreaterThanOrEqual(0); // the camera off: the caller there too
      expect(corner.lastIndexOf(1), JSON.stringify(seen.corner)).toBeGreaterThan(corner.indexOf(0)); // then the agent
    }, 40_000);

    it('a camera switch whose bridge closes while the voip stack is looked up switches nothing', async () => {
      await withBridge({ video: true }, async ({ p, media, handle }) => {
        await media.answer('CALL1', { video: true });
        await p.evaluate(() => { (window as any).__fakeWa.hangStack = true; });
        const switching = handle.setCameraMuted(false).then(() => 'switched', (e: Error) => e.message);
        expect(await until(() => p.evaluate(() => !!(window as any).__fakeWa.releaseStack), 2000)).toBe(true); // it looks the stack up
        await handle.close(); // the coordinator closes the bridge meanwhile
        await p.evaluate(() => { const f = (window as any).__fakeWa; f.hangStack = false; f.releaseStack(); });
        expect(await switching).toBe('Media bridge closed');
        expect(await p.evaluate(() => (window as any).__fakeWa.videoMutes)).toEqual([]);
      });
    });

    it('a camera mute that WhatsApp Web never answers: the agent leaves the camera at once all the same, and the mute rejects at its 5 s deadline', async () => {
      await withBridge({ video: true }, async ({ p, media, handle }) => {
        await media.answer('CALL1', { video: true });
        await handle.connectAgentVideo(agentVideoProducerId);
        await handle.setCameraMuted(false);
        expect(await until(async () => (await cameraCarriesInPage(p, AGENT_RGB)) < NEAR, 10_000)).toBe(true);
        await p.evaluate(() => { (window as any).__fakeWa.hangMute = true; });
        const t0 = Date.now();
        const muting = handle.setCameraMuted(true).then(() => 'muted', (e: Error) => e.message);
        await handle.disconnectAgentVideo();
        expect(await until(async () => (await cameraCarriesInPage(p, BLACK_RGB)) < NEAR, 2_000)).toBe(true);
        expect(Date.now() - t0).toBeLessThan(3000); // well before the mute's deadline
        expect(await Promise.race([muting, sleep(8000).then(() => 'still pending after 8 s')])).toContain('The camera did not switch in time');
        expect(Date.now() - t0).toBeGreaterThanOrEqual(4500); // at the deadline, not before it
        expect(await p.evaluate(() => (window as any).__fakeWa.videoMutes)).toEqual([false, true]); // started: WhatsApp Web may still switch late
      });
    });

    it("a caller-video attach whose bridge closes while it waits for WhatsApp Web's canvas leaves no poll and captures nothing", async () => {
      const before = async (p: any) => {
        await p.evaluate(() => { (window as any).__fakeWa.drawsCaller = false; });
        await trackPolls(p);
        await watchCaptures(p);
      };
      await withBridge({ video: true, before }, async ({ p, media, handle }) => {
        await media.answer('CALL1', { video: true });
        const attaching = handle.attachCallerVideo().then(() => 'attached', (e: Error) => e.message);
        await sleep(300); // the attach looks for the canvas
        await handle.close();
        await p.evaluate(() => (window as any).__fakeWa.showCaller()); // the canvas turns up only now
        expect(await attaching).toBe('Media bridge closed');
        expect(await captures(p)).toEqual([]);
        expect(await liveIntervals(p)).toBe(2); // the fake's painter and the camera's redraw: nothing of the bridge's
      });
    });

    it("a caller-video attach whose bridge closes while it captures WhatsApp Web's canvas leaves no poll, and the capture goes with the bridge", async () => {
      await withBridge({ video: true, before: async (p) => { await trackPolls(p); await watchCaptures(p); } }, async ({ p, media, handle }) => {
        await media.answer('CALL1', { video: true });
        // the producer takes the capture, and the attach is held right after
        await p.evaluate(() => {
          const w = window as any;
          const producer = w.__mwBridge.callerVideo;
          const replace = producer.replaceTrack.bind(producer);
          producer.replaceTrack = async (args: unknown) => {
            await replace(args);
            await new Promise<void>((resolve) => { w.__releaseCapture = resolve; });
          };
        });
        const attaching = handle.attachCallerVideo().then(() => 'attached', (e: Error) => e.message);
        expect(await until(() => p.evaluate(() => !!(window as any).__releaseCapture), 2000)).toBe(true);
        expect(await captures(p)).toEqual(['live']);
        await handle.close();
        await p.evaluate(() => (window as any).__releaseCapture());
        expect(await attaching).toBe('Media bridge closed');
        expect(await captures(p)).toEqual(['ended']);
        expect(await liveIntervals(p)).toBe(2); // the fake's painter and the camera's redraw: nothing of the bridge's
      });
    });
  });
}, 120_000);
