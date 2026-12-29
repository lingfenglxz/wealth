import json
from datetime import date, timedelta
from ssq_core import *
from coverage_v5 import COMPOUND, VERSION, LEGACY, compound_report, evaluate, spread

def browser_request(text):
    payload = json.loads(text)
    draws = [SsqDraw(**item) for item in payload['draws']]
    if payload['action'] == 'settle':
        actual = {d.issue: d for d in draws}
        return json.dumps({run['id']: build_server_settlement(actual[run['targetIssue']], run['predictions'])
                           for run in payload['runs'] if run['targetIssue'] in actual}, ensure_ascii=False)
    plan = payload['plan']
    version = LEGACY if plan['modelVersion'] == 'auto' else plan['modelVersion']
    window = plan['recentWindow']
    shape = tuple(plan[k] for k in ('singleCount', 'compoundCount', 'redCount', 'blueCount'))
    if version not in (COMPOUND, VERSION, LEGACY, *MODEL_CONFIGS) or not 30 <= window <= 500:
        raise ValueError('模型或窗口无效')
    if shape != ((3, 0, 6, 1) if version == VERSION else (0, 1, 6, 3)):
        raise ValueError('每期方案固定 3 注，共 6 元')
    evaluation = payload.get('evaluation') or {}
    if (evaluation.get('evaluationVersion'), evaluation.get('latestIssue'), evaluation.get('recentWindow')) != (COMPOUND, draws[0].issue, window):
        evaluation = evaluate(draws, window)
    weights = evaluation['legacyWeights']
    base = LEGACY if version in (VERSION, COMPOUND) else version
    analysis = analyze(draws, window, base)
    predictions = recommend(draws, 0, 1, 6, 3, analysis, base, window, fusion_weights=weights)
    rankings = build_number_rankings(draws, base, window)
    if version == COMPOUND:
        predictions = [compound_report(draws, predictions[0], window, rankings)]
        order = [row['number'] for row in rankings['blues']]
        analysis.update(hotBlues=order[:5], coldBlues=order[:-6:-1])
        narrative = ['一组 6 红 3 蓝复式，三注共用六个红球，合计 6 元。',
                     '蓝球独立加权抽样，历史表现不能预测下期开奖。']
    elif version == VERSION:
        predictions = spread(draws, predictions[0], window)
        narrative = ['三注合计 6 元，覆盖 18 个红球和 3 个蓝球。', '第一注沿用融合红球，另外两注从剩余号码中分散选择。']
    else:
        narrative = build_narrative(analysis, version)
    # Preserve the historical sampling seed, then label the next scheduled draw.
    latest = date.fromisoformat(draws[0].date)
    scheduled = latest + timedelta(days=1)
    while scheduled.weekday() not in (1, 3, 6):
        scheduled += timedelta(days=1)
    if scheduled.year != latest.year:
        analysis['targetIssue'] = f'{scheduled.year}001'
    score = next(r['selectionScore'] for r in evaluation['modelReports'] if r['version'] == version)
    for prediction in predictions:
        prediction['targetIssue'] = analysis['targetIssue']
        prediction['score'] = score
    return json.dumps(dict(analysis=analysis, predictions=predictions, evaluation=evaluation,
                          narrative=narrative, weights=weights,
                          rankings=rankings), ensure_ascii=False)
