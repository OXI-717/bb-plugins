import type {VpnState} from './vpn-evidence.js';
import type {StopReason} from './contract.js';

/**
 * How long a selected machine may stay continuously unobservable before Guard
 * acts on running work (thread stops, native suspension, automation holds).
 * Admission of new turns and Pooler decisions never use this grace period.
 */
export const OBSERVATION_GRACE_MS=90_000;
/**
 * How long a failed traffic probe right after connected evidence must persist
 * before Guard acts on running work. Live MacMax probe flaps recover in 10–16 s.
 * Admission of new turns still denies a fresh failed probe immediately, and
 * route or core loss is never delayed.
 */
export const PROBE_FAILURE_CONFIRM_MS=20_000;

export type UnobservedReason='host_rpc_failed'|'host_catalog_unavailable';
export type NetworkMode='direct'|'vpn-required';
/** One read of a selected machine: either it answered, or it could not be observed. */
export type Reading=
  |{kind:'evidence';state:VpnState;reason:StopReason|undefined}
  |{kind:'unobservable';reason:UnobservedReason};
/**
 * Effective decision basis for actions on running work.
 * - `connected`: the latest effective evidence is connected.
 * - `blocked`: the latest effective evidence explicitly says not connected.
 * - `expired`: unobservable for longer than the grace period.
 * - `pending`: unobservable within the grace period and no evidence since start.
 * - `confirming`: a failed probe directly after connected evidence, younger than
 *   the confirmation window; reported, but not yet acted on.
 */
export type Verdict=
  |{kind:'connected'}
  |{kind:'blocked';state:VpnState;reason:StopReason}
  |{kind:'expired';reason:UnobservedReason}
  |{kind:'pending'}
  |{kind:'confirming';state:VpnState;reason:StopReason};

type Evidence={state:VpnState;reason:StopReason|undefined;receivedAt:number};
type Track={networkMode:NetworkMode;readAt:number;evidence:Evidence|null;unobservedSince:number|null;unobservedReason:UnobservedReason|null;confirmingSince:number|null};

export function observationTracker(graceMs=OBSERVATION_GRACE_MS,confirmMs=PROBE_FAILURE_CONFIRM_MS) {
  const tracks=new Map<string,Track>();
  const fromEvidence=(track:Track,now:number):Verdict=>{
    const evidence=track.evidence!;
    if(evidence.state==='connected')return {kind:'connected'};
    const reason=evidence.reason??'invalid_evidence';
    if(track.confirmingSince!==null&&now-track.confirmingSince<=confirmMs)return {kind:'confirming',state:evidence.state,reason};
    return {kind:'blocked',state:evidence.state,reason};
  };
  return {
    /** `readAt` is when the read started; an older read finishing late never overrides a newer one. */
    record(hostId:string,networkMode:NetworkMode,reading:Reading,readAt:number,receivedAt:number) {
      let track=tracks.get(hostId);
      // Evidence of one network mode says nothing about the other.
      if(!track||track.networkMode!==networkMode)track={networkMode,readAt:Number.NEGATIVE_INFINITY,evidence:null,unobservedSince:null,unobservedReason:null,confirmingSince:null};
      tracks.set(hostId,track);
      if(readAt<track.readAt)return;
      track.readAt=readAt;
      if(reading.kind==='evidence') {
        // Only a failed probe that follows connected evidence (or continues such a
        // streak) is confirmed; any other negative evidence acts immediately.
        const probeFlap=reading.state!=='connected'&&reading.reason==='probe_failed';
        const previous=track.evidence;
        if(!probeFlap)track.confirmingSince=null;
        else if(previous?.state==='connected')track.confirmingSince=readAt;
        else if(!(previous?.reason==='probe_failed'&&track.confirmingSince!==null))track.confirmingSince=null;
        track.evidence={state:reading.state,reason:reading.state==='connected'?undefined:reading.reason,receivedAt};
        track.unobservedSince=null;track.unobservedReason=null;
      } else {
        track.unobservedSince??=readAt;
        track.unobservedReason=reading.reason;
      }
    },
    verdict(hostId:string,now:number):Verdict {
      const track=tracks.get(hostId);
      if(!track)return {kind:'pending'};
      if(track.unobservedSince===null)return track.evidence?fromEvidence(track,now):{kind:'pending'};
      if(now-track.unobservedSince>graceMs)return {kind:'expired',reason:track.unobservedReason??'host_rpc_failed'};
      return track.evidence?fromEvidence(track,now):{kind:'pending'};
    },
    view(hostId:string):{lastEvidenceAt:number|null;unobservedSince:number|null} {
      const track=tracks.get(hostId);
      return {lastEvidenceAt:track?.evidence?.receivedAt??null,unobservedSince:track?.unobservedSince??null};
    },
    retain(hostIds:readonly string[]) {
      const keep=new Set(hostIds);
      for(const id of [...tracks.keys()])if(!keep.has(id))tracks.delete(id);
    },
  };
}
export type ObservationTracker=ReturnType<typeof observationTracker>;
/** Blocked or expired: act on running work for this machine. */
export const actsOnRunningWork=(verdict:Verdict|undefined)=>verdict?.kind==='blocked'||verdict?.kind==='expired';
