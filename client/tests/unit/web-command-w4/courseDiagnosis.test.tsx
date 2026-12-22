import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { CourseEditor } from '../../../src/web/course-editor/CourseEditor';
import {
  checkpointFrictionLabel,
  formatFrictionRate,
  sortCheckpointFrictionItems,
  summarizeCheckpointFriction,
  type CheckpointFrictionResponse,
} from '../../../src/web/course-editor/checkpointFriction';
import { diagnoseCourse } from '../../../src/web/course-editor/diagnosis';
import { courseMetrics, createCourseModel } from '../../../src/web/course-editor/model';

const BASE: readonly [number, number] = [116.397428, 39.90923];

function offsetEast(meters: number): [number, number] {
  const degrees = meters / (111_320 * Math.cos((BASE[1] * Math.PI) / 180));
  return [BASE[0] + degrees, BASE[1]];
}

function lineModel(controlCount: number, spacingM: number) {
  return createCourseModel({
    controls: Array.from({ length: controlCount }, (_, index) => {
      const [lng, lat] = offsetEast(index * spacingM);
      return { lng, lat, code: index === 0 ? 'A3' : index === 1 ? 'C4' : 'K7' };
    }),
  });
}

function diagnose(controlCount: number, spacingM: number, gpsRadiusM = 15) {
  const model = lineModel(controlCount, spacingM);
  return { model, diagnosis: diagnoseCourse(model, courseMetrics(model, gpsRadiusM)) };
}

const FRICTION_RESPONSE: CheckpointFrictionResponse = {
  event_id: 12,
  source_event_id: 8,
  items: [
    {
      seq: 3,
      code: 'C4',
      total_attempts: 10,
      gps_fail_rate: 0.3,
      retake_count: 2,
      missing_rate: 0.1,
      appeal_count: 1,
      level: 'WARNING',
      advice: '上次缺卡率偏高，建议核查点标显著度',
    },
    {
      seq: 2,
      code: 'A3',
      total_attempts: 8,
      gps_fail_rate: 0.5,
      retake_count: 3,
      missing_rate: 0.25,
      appeal_count: 3,
      level: 'HIGH',
      advice: '排查遮挡或适当调大容许半径',
    },
    {
      seq: 1,
      code: 'K7',
      total_attempts: 8,
      gps_fail_rate: 0,
      retake_count: 0,
      missing_rate: 0,
      appeal_count: 0,
      level: 'OK',
      advice: null,
    },
  ],
};

describe('diagnoseCourse planar metric diagnosis', () => {
  it('waits for a control and at least one leg before diagnosing', () => {
    const empty = createCourseModel();
    const emptyDiagnosis = diagnoseCourse(empty, courseMetrics(empty, 25));
    expect(emptyDiagnosis.ready).toBe(false);
    expect(emptyDiagnosis.styleKey).toBe('PENDING');
    expect(emptyDiagnosis.styleHint).toContain('至少添加 1 个打卡点');

    const single = createCourseModel({ controls: [{ ...toLngLat(0), code: 'A3' }] });
    const singleDiagnosis = diagnoseCourse(single, courseMetrics(single, 25));
    expect(singleDiagnosis.ready).toBe(false);
    expect(singleDiagnosis.legCount).toBe(0);
  });

  it('classifies a short dense course as 百米高密技术型 with planar metric reasons', () => {
    const { diagnosis } = diagnose(9, 40);
    expect(diagnosis.ready).toBe(true);
    expect(diagnosis.styleKey).toBe('HUNDRED_TECHNICAL');
    expect(diagnosis.styleLabel).toBe('百米高密技术型');
    expect(diagnosis.legCount).toBe(8);
    expect(diagnosis.controlCount).toBe(9);
    expect(diagnosis.totalDistanceM).toBeGreaterThan(315);
    expect(diagnosis.totalDistanceM).toBeLessThan(325);
    expect(diagnosis.averageLegM).toBeCloseTo(diagnosis.totalDistanceM / 8, 6);
    expect(diagnosis.metersPerControl).toBeCloseTo(diagnosis.totalDistanceM / 9, 6);
    expect(diagnosis.controlsPerKm).toBeGreaterThan(25);
    expect(diagnosis.difficultyScore).toBeGreaterThanOrEqual(25);
    expect(diagnosis.difficultyScore).toBeLessThan(50);
    expect(diagnosis.reasons[0]).toContain('平面米制');
    expect(diagnosis.reasons[0]).toContain('9 个打卡点');
  });

  it('classifies dense 3–4 km courses as 短距技术型 and balanced ones as 中距均衡型', () => {
    const short = diagnose(19, 3500 / 18).diagnosis;
    expect(short.styleKey).toBe('SHORT_TECHNICAL');
    expect(short.styleLabel).toBe('短距技术型');
    expect(short.totalDistanceM).toBeGreaterThan(3400);
    expect(short.totalDistanceM).toBeLessThan(3600);
    expect(short.difficultyKey).toBe('CHALLENGE');

    const middle = diagnose(11, 400).diagnosis;
    expect(middle.styleKey).toBe('MIDDLE_BALANCED');
    expect(middle.styleLabel).toBe('中距均衡型');
    expect(middle.totalDistanceM).toBeGreaterThan(3900);
    expect(middle.totalDistanceM).toBeLessThan(4100);
  });

  it('classifies long courses as 长距耐力型 and keeps the score bounded', () => {
    const long = diagnose(13, 700).diagnosis;
    expect(long.styleKey).toBe('LONG_ENDURANCE');
    expect(long.styleLabel).toBe('长距耐力型');
    expect(long.totalDistanceM).toBeGreaterThan(8000);
    expect(long.difficultyScore).toBeGreaterThanOrEqual(50);
    expect(long.difficultyScore).toBeLessThanOrEqual(100);
  });

  it('reports overlapping allowed circles without changing the ready state', () => {
    const { diagnosis } = diagnose(2, 20, 15);
    expect(diagnosis.ready).toBe(true);
    expect(diagnosis.overlapCount).toBe(1);
    expect(diagnosis.reasons.some((reason) => reason.includes('相邻容许圆重叠'))).toBe(true);
  });
});

describe('checkpoint friction summarisation', () => {
  it('sorts attention items by severity and builds a clone-source summary', () => {
    const sorted = sortCheckpointFrictionItems(FRICTION_RESPONSE.items);
    expect(sorted.map((item) => item.seq)).toEqual([2, 3, 1]);

    const summary = summarizeCheckpointFriction(FRICTION_RESPONSE);
    expect(summary.hasSource).toBe(true);
    expect(summary.totalCount).toBe(3);
    expect(summary.highCount).toBe(1);
    expect(summary.warningCount).toBe(1);
    expect(summary.hasAttention).toBe(true);
    expect(summary.attentionItems.map((item) => item.seq)).toEqual([2, 3]);
    expect(summary.summaryText).toContain('克隆源赛事 #8');
    expect(summary.summaryText).toContain('高摩擦 1');
    expect(summary.summaryText).toContain('需关注 1');
    expect(summary.summaryText).toContain('第 2 点（A3）');
  });

  it('handles missing sources, empty responses and rate formatting', () => {
    const noSource = summarizeCheckpointFriction({ event_id: 5, source_event_id: null, items: [] });
    expect(noSource.hasSource).toBe(false);
    expect(noSource.hasAttention).toBe(false);
    expect(noSource.summaryText).toBe('');
    expect(summarizeCheckpointFriction(null).totalCount).toBe(0);

    expect(formatFrictionRate(0.256)).toBe('26%');
    expect(formatFrictionRate(0)).toBe('0%');
    expect(formatFrictionRate(Number.NaN)).toBe('0%');
    expect(checkpointFrictionLabel({ seq: 4, code: null })).toBe('第 4 点');
    expect(checkpointFrictionLabel({ seq: 4, code: 'A3' })).toBe('第 4 点（A3）');
  });
});

function toLngLat(meters: number) {
  const [lng, lat] = offsetEast(meters);
  return { lng, lat };
}

describe('CourseEditor insight cards', () => {
  it('renders the diagnosis card even when the draft is empty', () => {
    const html = renderToStaticMarkup(<CourseEditor />);
    expect(html).toContain('data-testid="course-diagnosis-card"');
    expect(html).toContain('路线难度与风格诊断');
    expect(html).toContain('平面米制');
    expect(html).toContain('待补全');
    expect(html).not.toContain('data-testid="checkpoint-friction-card"');
  });

  it('renders live diagnosis values and the friction states', () => {
    const initialCourse = {
      controls: Array.from({ length: 9 }, (_, index) => ({
        ...toLngLat(index * 40),
        code: `A${index + 1}`,
      })),
    };
    const withDiagnosis = renderToStaticMarkup(
      <CourseEditor initialCourse={initialCourse} gpsRadiusM={15} />,
    );
    expect(withDiagnosis).toContain('百米高密技术型');
    expect(withDiagnosis).toContain('仅按 GCJ-02 坐标平面直线距离');

    const loading = renderToStaticMarkup(
      <CourseEditor
        initialCourse={initialCourse}
        friction={{ status: 'loading', response: null }}
      />,
    );
    expect(loading).toContain('data-testid="checkpoint-friction-card"');
    expect(loading).toContain('正在读取克隆源摩擦度');

    const ready = renderToStaticMarkup(
      <CourseEditor
        initialCourse={initialCourse}
        friction={{ status: 'ready', response: FRICTION_RESPONSE }}
      />,
    );
    expect(ready).toContain('克隆源检查点摩擦度体检');
    expect(ready).toContain('来源赛事 #8');
    expect(ready).toContain('排查遮挡或适当调大容许半径');
    expect(ready).toContain('data-level="HIGH"');

    const failed = renderToStaticMarkup(
      <CourseEditor initialCourse={initialCourse} friction={{ status: 'error', response: null }} />,
    );
    expect(failed).toContain('摩擦度体检暂不可用');
  });
});
