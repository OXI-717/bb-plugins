import {describe,expect,it} from 'vitest';
import {assessNativeQuota} from './native-admission.js';
import {nativeQuotaMaxAgeMs,nativeQuotaWindowsSchema,type NativeQuotaView} from './native-quota-wire.js';

// Synthetic measurements only.
const HOUR=3_600_000,NOW=Date.UTC(2026,0,7,12);
const GEMINI='Gemini Models',OTHER='Claude and GPT models';
type Window='fiveHour'|'weekly';
const row=(window:Window,used:number,resetAt=NOW+(window==='weekly'?84:2.5)*HOUR,group=GEMINI)=>({group,window,remainingPercent:100-used,resetAt});
const reading=(...rows:NativeQuotaView['rows']):NativeQuotaView=>({observedAt:NOW-60_000,rows});
// The same share at any time, unless a test is about its growth.
const flat={early:.6,late:.6};

describe('the cap in one window',()=>{
  it.each<[string,number,string]>([
    ['below',59.9,'open'],['at',60,'reserve-only'],['above',61,'reserve-only'],
  ])('%s the cap',(_name,used,state)=>{
    for(const window of ['fiveHour','weekly'] as const){
      const other=window==='weekly'?'fiveHour':'weekly';
      expect(assessNativeQuota(reading(row(window,used),row(other,5)),flat,NOW).state).toBe(state);
    }
  });

  it('is closed exactly at every whole percent of the cap',()=>{
    for(let percent=1;percent<100;percent++){
      const cap={early:percent/100,late:percent/100};
      expect(assessNativeQuota(reading(row('weekly',percent),row('fiveHour',0)),cap,NOW).state,`${percent} %`).toBe('reserve-only');
      expect(assessNativeQuota(reading(row('weekly',percent-.1),row('fiveHour',0)),cap,NOW).state,`below ${percent} %`).toBe('open');
    }
  });

  it('does not exist until the owner sets it: 99 % used is still open',()=>{
    const verdict=assessNativeQuota(reading(row('fiveHour',99),row('weekly',99)),null,NOW);
    expect(verdict).toMatchObject({state:'open',opensAt:null,windows:{fiveHour:{limit:null},weekly:{limit:null}}});
  });

  it('grows from early to late, and names the moment when it passes the share used',()=>{
    const cap={early:.4,late:.8};
    // Half of the week is over: 60 % is allowed now, 70 % after three quarters.
    const verdict=assessNativeQuota(reading(row('weekly',70),row('fiveHour',0)),cap,NOW);
    expect(verdict.state).toBe('reserve-only');
    expect(verdict.windows.weekly!.limit).toBeCloseTo(.6,6);
    expect(Math.abs(verdict.opensAt!-(NOW+42*HOUR))).toBeLessThan(2_000);
    const at=(now:number)=>assessNativeQuota({...reading(row('weekly',70),row('fiveHour',0,NOW+80*HOUR)),observedAt:now},cap,now).state;
    expect(at(verdict.opensAt!-2_000)).toBe('reserve-only');
    expect(at(verdict.opensAt!)).toBe('open');
  });
});

describe('two windows together',()=>{
  it('closes when either window is at its cap and opens with the last of them',()=>{
    const short=row('fiveHour',80),week=row('weekly',70);
    expect(assessNativeQuota(reading(short,row('weekly',10)),flat,NOW)).toMatchObject({state:'reserve-only',opensAt:short.resetAt});
    expect(assessNativeQuota(reading(row('fiveHour',10),week),flat,NOW)).toMatchObject({state:'reserve-only',opensAt:week.resetAt});
    expect(assessNativeQuota(reading(short,week),flat,NOW)).toMatchObject({state:'reserve-only',opensAt:week.resetAt});
  });

  it('opens after the reset of the only closed window, although the measurement is from before it',()=>{
    const short=row('fiveHour',90,NOW+30_000),week=row('weekly',10),stored=reading(short,week);
    expect(assessNativeQuota(stored,flat,NOW).state).toBe('reserve-only');
    const after=assessNativeQuota(stored,flat,NOW+30_000);
    expect(after).toMatchObject({state:'open',opensAt:null});
    expect(after.windows).toMatchObject({fiveHour:{utilization:.9,stale:true},weekly:{stale:false}});
  });

  it('stays closed after the reset of one window while the other one is at its cap',()=>{
    const week=row('weekly',70);
    expect(assessNativeQuota(reading(row('fiveHour',90,NOW+30_000),week),flat,NOW+30_000))
      .toMatchObject({state:'reserve-only',opensAt:week.resetAt});
  });

  it('is exhausted for priority threads too, and they come back before ordinary sessions',()=>{
    const short=row('fiveHour',100),week=row('weekly',70);
    expect(assessNativeQuota(reading(short,week),flat,NOW))
      .toMatchObject({state:'exhausted',priorityOpensAt:short.resetAt,opensAt:week.resetAt});
    expect(assessNativeQuota(reading(short,week),null,NOW))
      .toMatchObject({state:'exhausted',priorityOpensAt:short.resetAt,opensAt:short.resetAt});
  });
});

describe('several model groups',()=>{
  it('judges the cap by the busiest group and shows that one',()=>{
    const verdict=assessNativeQuota(reading(row('fiveHour',10),row('weekly',10),row('fiveHour',10,undefined,OTHER),row('weekly',75,undefined,OTHER)),flat,NOW);
    expect(verdict).toMatchObject({state:'reserve-only',windows:{fiveHour:{utilization:.1},weekly:{utilization:.75}}});
  });

  it('keeps an account that has one usable group, and marks it as a worse choice',()=>{
    const spent=row('weekly',100),usable=row('weekly',40,undefined,OTHER);
    const short=[row('fiveHour',10),row('fiveHour',10,undefined,OTHER)];
    expect(assessNativeQuota(reading(...short,spent,usable),null,NOW)).toMatchObject({state:'open',partly:true});
    expect(assessNativeQuota(reading(...short,spent,{...usable,remainingPercent:0,resetAt:NOW+HOUR}),null,NOW))
      .toMatchObject({state:'exhausted',partly:false,opensAt:NOW+HOUR});
  });
});

describe('the reason a client can show',()=>{
  it('names the group and the window that open last, and the use of every group',()=>{
    const verdict=assessNativeQuota(reading(row('fiveHour',80),row('weekly',10),row('fiveHour',10,undefined,OTHER),row('weekly',75,undefined,OTHER)),flat,NOW);
    expect(verdict.closedBy).toEqual({group:OTHER,window:'weekly'});
    expect(verdict.windows.fiveHour).toMatchObject({group:GEMINI,groups:[{group:GEMINI,utilization:.8,closed:true},{group:OTHER,utilization:.1,closed:false}]});
    expect(verdict.windows.weekly).toMatchObject({group:OTHER,groups:[{group:GEMINI,utilization:.1,closed:false},{group:OTHER,utilization:.75,closed:true}]});
    const spent=assessNativeQuota(reading(row('fiveHour',100),row('weekly',10)),null,NOW);
    expect(spent.closedBy).toEqual({group:GEMINI,window:'fiveHour'});
    expect(assessNativeQuota(reading(row('fiveHour',10),row('weekly',10)),flat,NOW).closedBy).toBeNull();
  });

  it('states the cap of each group, which depends on its own reset',()=>{
    const {weekly}=assessNativeQuota(reading(row('weekly',50,NOW+42*HOUR),row('weekly',70,NOW+126*HOUR,OTHER),row('fiveHour',0)),{early:.4,late:.8},NOW).windows;
    expect(weekly).toMatchObject({group:OTHER,groups:[{group:GEMINI,closed:false},{group:OTHER,closed:true}]});
    expect(weekly!.groups!.map(({limit})=>limit)).toEqual([expect.closeTo(.7),expect.closeTo(.5)]);
    expect(weekly!.limit).toBeCloseTo(.5);
    expect(nativeQuotaWindowsSchema.safeParse({fiveHour:null,weekly}).success).toBe(true);
  });
});

describe('a cap of zero: a personal reserve',()=>{
  const none={early:0,late:0};
  it('keeps ordinary sessions out for good, with full, unknown, old and reset quota',()=>{
    const untouched=reading(row('fiveHour',0),row('weekly',0));
    for(const [stored,now] of [[untouched,NOW],[undefined,NOW],[{...untouched,observedAt:NOW-nativeQuotaMaxAgeMs},NOW],
      [reading(row('fiveHour',50,NOW+30_000),row('weekly',50,NOW+30_000)),NOW+30_000]] as const)
      expect(assessNativeQuota(stored,none,now)).toMatchObject({state:'reserve-only',opensAt:null,priorityOpensAt:null});
  });
  it('still tells priority threads when an exhausted window opens',()=>{
    const short=row('fiveHour',100);
    expect(assessNativeQuota(reading(short,row('weekly',10)),none,NOW)).toMatchObject({state:'exhausted',opensAt:null,priorityOpensAt:short.resetAt});
  });
});

describe('quota that is not known',()=>{
  it('says so without a measurement, with an old one and with one from the future',()=>{
    const stored=reading(row('fiveHour',100),row('weekly',100));
    expect(assessNativeQuota(undefined,flat,NOW)).toEqual({state:'quota-unknown',known:false,nearlySpent:false,opensAt:null,closedBy:null,priorityOpensAt:null,partly:false,windows:{fiveHour:null,weekly:null}});
    expect(assessNativeQuota({...stored,observedAt:NOW-nativeQuotaMaxAgeMs+1},flat,NOW).state).toBe('exhausted');
    for(const observedAt of [NOW-nativeQuotaMaxAgeMs,NOW+1]){
      const old=assessNativeQuota({...stored,observedAt},flat,NOW);
      expect(old).toMatchObject({state:'quota-unknown',opensAt:null,windows:{fiveHour:{utilization:1,stale:true},weekly:{stale:true}}});
    }
  });

  it('keeps an old measurement as a lower bound until its window is reset',()=>{
    const old=(week:number,resetAt=NOW+HOUR)=>({...reading(row('fiveHour',5),row('weekly',week,resetAt)),observedAt:NOW-2*HOUR});
    const at=(stored:NativeQuotaView,now=NOW)=>{const {state,nearlySpent}=assessNativeQuota(stored,null,now);return [state,nearlySpent];};
    expect(at(old(90))).toEqual(['quota-unknown',true]);
    expect(at(old(100))).toEqual(['quota-unknown',true]);
    expect(at(old(89))).toEqual(['quota-unknown',false]);
    expect(at(old(95),NOW+HOUR)).toEqual(['quota-unknown',false]);
    // Fresh quota is judged by itself.
    expect(at(reading(row('fiveHour',5),row('weekly',95)))).toEqual(['open',false]);
  });

  it('says so when both windows have been reset since',()=>{
    const stored=reading(row('fiveHour',100,NOW-1),row('weekly',100,NOW));
    expect(assessNativeQuota(stored,flat,NOW).state).toBe('quota-unknown');
  });

  it('always answers in the form the clients read',()=>{
    for(const stored of [undefined,reading(row('weekly',70)),reading(row('fiveHour',100),row('weekly',0))]){
      const {windows}=assessNativeQuota(stored,{early:.4,late:.8},NOW);
      expect(nativeQuotaWindowsSchema.parse(windows)).toEqual(windows);
    }
  });
});
