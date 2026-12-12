import { describe, expect, it } from 'vitest';
import {
  INITIAL_REFRESH_FEEDBACK,
  refreshFeedbackReducer,
  shouldApplyLoadResponse,
  type RefreshFeedback,
  type RefreshFeedbackEvent,
} from './AdminMonitorPage';

// G1 回归：手动反馈必须与数据快照一致。快照序号由 load 成功时递增，
// 这里用纯函数确定性复现“手动失败后自动成功”与“自动成功先于手动失败”两种请求顺序。

function apply(
  events: RefreshFeedbackEvent[],
  start: RefreshFeedback = INITIAL_REFRESH_FEEDBACK,
): RefreshFeedback {
  return events.reduce(refreshFeedbackReducer, start);
}

function start(attempt = 1): RefreshFeedbackEvent {
  return { type: 'manualStart', attempt };
}

function result(opts: {
  ok: boolean;
  attempt?: number;
  at?: number;
  seqAtStart?: number;
  seqNow?: number;
}): RefreshFeedbackEvent {
  const seqAtStart = opts.seqAtStart ?? 3;
  return {
    type: 'manualResult',
    attempt: opts.attempt ?? 1,
    ok: opts.ok,
    at: opts.at ?? 1000,
    seqAtStart,
    seqNow: opts.seqNow ?? seqAtStart,
  };
}

const autoSuccess: RefreshFeedbackEvent = { type: 'autoSuccess' };

describe('现场看板手动刷新反馈状态机', () => {
  it('顺序 A：手动失败后自动成功，清除陈旧失败条且不插入新状态条', () => {
    const failed = apply([start(), result({ ok: false, seqAtStart: 3, seqNow: 3 })]);
    expect(failed.state).toBe('failed');
    expect(failed.at).toBe(1000);
    // 此刻尚无更新快照，“当前显示内容未更新”仍准确。
    expect(failed.contentStale).toBe(true);

    const recovered = refreshFeedbackReducer(failed, autoSuccess);
    expect(recovered.state).toBe('idle');
    expect(recovered.at).toBeNull();
    expect(recovered.contentStale).toBe(false);
  });

  it('顺序 B：自动成功先于手动失败，失败条不再声称内容未更新', () => {
    const inFlight = apply([start()]);
    const polled = refreshFeedbackReducer(inFlight, autoSuccess);
    // 自动成功不打断在途手动请求的进行中反馈。
    expect(polled.state).toBe('refreshing');

    const failed = refreshFeedbackReducer(
      polled,
      result({ ok: false, seqAtStart: 3, seqNow: 4 }),
    );
    expect(failed.state).toBe('failed');
    expect(failed.at).toBe(1000);
    // 期间已有更新快照，文案切换为“显示内容已更新”。
    expect(failed.contentStale).toBe(false);

    // 后续自动成功同样清除该失败条。
    expect(refreshFeedbackReducer(failed, autoSuccess).state).toBe('idle');
  });

  it('手动成功写入完成反馈并保留时间', () => {
    const done = apply([start(), result({ ok: true, at: 1234, seqAtStart: 3, seqNow: 4 })]);
    expect(done.state).toBe('done');
    expect(done.at).toBe(1234);
    expect(done.contentStale).toBe(false);
  });

  it('连点只采纳最后一次尝试的结果', () => {
    const superseded = apply([start(1), start(2), result({ attempt: 1, ok: true })]);
    expect(superseded.state).toBe('refreshing');
    expect(superseded.attempt).toBe(2);

    const last = refreshFeedbackReducer(
      superseded,
      result({ attempt: 2, ok: false, seqAtStart: 5, seqNow: 5 }),
    );
    expect(last.state).toBe('failed');
    expect(last.contentStale).toBe(true);
  });

  it('自动成功保持静默：idle/done/refreshing 均不产生新状态条', () => {
    expect(refreshFeedbackReducer(INITIAL_REFRESH_FEEDBACK, autoSuccess)).toEqual(
      INITIAL_REFRESH_FEEDBACK,
    );
    const done = apply([start(), result({ ok: true })]);
    expect(refreshFeedbackReducer(done, autoSuccess)).toEqual(done);
    const refreshing = apply([start()]);
    expect(refreshFeedbackReducer(refreshing, autoSuccess)).toEqual(refreshing);
  });

  it('失败条被自动成功清除后，可再次发起手动刷新', () => {
    const cleared = apply([start(), result({ ok: false }), autoSuccess, start(2)]);
    expect(cleared.state).toBe('refreshing');
    expect(cleared.attempt).toBe(2);
    expect(cleared.at).toBeNull();
  });
});

// G1 延伸回归：较早手动响应须在数据（快照序号）与反馈两处一起丢弃。
// 这里用导出的判定函数模拟 load 成功路径对快照序号的门控，与组件接线一致；
// 自动/初始加载始终采用，保留 R1 顺序 A/B 的轮询恢复语义。
function applySuccessSeq(
  seq: number,
  mode: 'initial' | 'manual' | 'auto',
  attempt: number | undefined,
  latestAttempt: number,
): number {
  return shouldApplyLoadResponse(mode, attempt, latestAttempt) ? seq + 1 : seq;
}

describe('现场看板手动刷新数据采用与乱序丢弃（G1 延伸）', () => {
  it('顺序 C：较早手动成功在较新手动失败后被丢弃，数据与失败条保持一致', () => {
    let seq = 3;
    // A=attempt1 发起后挂起；自动轮询失败不写反馈；B=attempt2 发起并先失败。
    let feedback = apply([start(1), start(2)]);
    feedback = refreshFeedbackReducer(
      feedback,
      result({ attempt: 2, ok: false, seqAtStart: 3, seqNow: seq }),
    );
    expect(feedback.state).toBe('failed');
    expect(feedback.contentStale).toBe(true);

    // A 后到且成功，但 attempt1 已被 attempt2 取代：数据不采用，快照序号不递增。
    expect(shouldApplyLoadResponse('manual', 1, 2)).toBe(false);
    seq = applySuccessSeq(seq, 'manual', 1, 2);
    expect(seq).toBe(3);

    // A 的反馈结果被 attempt 守卫忽略，失败条仍准确描述未更新的显示内容。
    feedback = refreshFeedbackReducer(
      feedback,
      result({ attempt: 1, ok: true, seqAtStart: 3, seqNow: seq }),
    );
    expect(feedback.state).toBe('failed');
    expect(feedback.contentStale).toBe(true);
  });

  it('顺序 D：较早手动失败在较新手动成功后被丢弃，不覆盖错误与完成反馈', () => {
    let seq = 3;
    let feedback = apply([start(1), start(2)]);
    // B=attempt2 成功：数据采用，快照序号递增，写入完成反馈。
    expect(shouldApplyLoadResponse('manual', 2, 2)).toBe(true);
    seq = applySuccessSeq(seq, 'manual', 2, 2);
    expect(seq).toBe(4);
    feedback = refreshFeedbackReducer(
      feedback,
      result({ attempt: 2, ok: true, at: 1234, seqAtStart: 3, seqNow: seq }),
    );
    expect(feedback.state).toBe('done');

    // A=attempt1 后到失败：已被取代，数据/错误不采用，完成反馈保持不变。
    expect(shouldApplyLoadResponse('manual', 1, 2)).toBe(false);
    feedback = refreshFeedbackReducer(
      feedback,
      result({ attempt: 1, ok: false, seqAtStart: 3, seqNow: seq }),
    );
    expect(feedback.state).toBe('done');
    expect(feedback.at).toBe(1234);
  });

  it('数据采用判定：手动仅末次尝试采用，自动与初始始终采用', () => {
    expect(shouldApplyLoadResponse('manual', 2, 2)).toBe(true);
    expect(shouldApplyLoadResponse('manual', 1, 2)).toBe(false);
    expect(shouldApplyLoadResponse('auto', undefined, 2)).toBe(true);
    expect(shouldApplyLoadResponse('initial', undefined, 0)).toBe(true);
  });
});