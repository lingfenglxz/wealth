import json
import sys
import unittest
from update_data import PUBLIC, DATA
from update_archive import settle_archive

sys.path.insert(0, str(PUBLIC))
import ssq_core as core
from browser_api import browser_request

PLAN = dict(singleCount=3, compoundCount=0, redCount=6, blueCount=1,
            recentWindow=500, modelVersion='coverage_v5')


class CoverageTests(unittest.TestCase):
    def test_last_thursday_rolls_over_to_the_first_issue_of_next_year(self):
        data = json.loads(DATA.read_text(encoding='utf-8'))
        draws = [dict(data['draws'][0], issue='2026151', date='2026-12-31'), *data['draws']]
        payload = dict(action='recommend', draws=draws, plan=PLAN,
                       evaluation=dict(data['defaultEvaluation'], latestIssue='2026151'))
        report = json.loads(browser_request(json.dumps(payload)))
        self.assertEqual(report['analysis']['targetIssue'], '2027001')
        self.assertEqual({p['targetIssue'] for p in report['predictions']}, {'2027001'})

    def test_lucky_window_and_best_tier_only(self):
        for issue, total in [('2026013', 10), ('2026014', 20), ('2026075', 20), ('2026076', 10)]:
            draw = core.SsqDraw(issue, '2026-01-01', [1, 2, 3, 4, 5, 6], 1)
            p = dict(redBalls=[1, 2, 3, 7, 8, 9], blueBalls=[1, 2, 3])
            self.assertEqual(core.settle_server_prediction(p, draw)['prizeAmount'], total, issue)

    def test_repair_archived_zero_once(self):
        draw = dict(issue='2026068', date='2026-06-16', redBalls=[3, 5, 16, 18, 29, 32], blueBall=4)
        p = dict(redBalls=[5, 8, 12, 16, 28, 29], blueBalls=[6, 14, 15])
        run = dict(targetIssue=draw['issue'], predictions=[p], settlement={'simulatedPrizeAmount': 0})
        self.assertEqual(settle_archive({'runs': [run]}, [draw]), 1)
        self.assertEqual(run['settlement']['simulatedPrizeAmount'], 15)
        self.assertEqual(settle_archive({'runs': [run]}, [draw]), 0)

    def test_default_is_one_compound_with_fusion_reds_and_multiscale_blues(self):
        from coverage_v5 import DEFAULT_PLAN
        data = json.loads(DATA.read_text(encoding='utf-8'))
        def generate(plan):
            payload = dict(action='recommend', draws=data['draws'], plan=plan, evaluation=data['defaultEvaluation'])
            return json.loads(browser_request(json.dumps(payload)))
        report = generate(DEFAULT_PLAN)
        self.assertEqual(len(report['predictions']), 1)
        self.assertEqual(report['predictions'], data['defaultRecommendation']['predictions'])
        ticket = report['predictions'][0]
        self.assertEqual(ticket['modelVersion'], 'compound_v6')
        old = generate(dict(DEFAULT_PLAN, modelVersion='auto'))['predictions'][0]
        self.assertEqual(ticket['redBalls'], old['redBalls'])
        self.assertEqual(len(set(ticket['blueBalls'])), 3)
        self.assertEqual(len(ticket['ballDetails']), 9)
        blue = {r['number']: r['totalScore'] for r in report['rankings']['blues']}
        self.assertEqual({r['number']: r['totalScore'] for r in ticket['ballDetails'] if r['color'] == 'blue'},
                         {n: blue[n] for n in ticket['blueBalls']})
        with self.assertRaises(ValueError):
            generate(dict(DEFAULT_PLAN, blueCount=4))

    def test_v5_keeps_three_blues_and_spreads_eighteen_reds(self):
        data = json.loads(DATA.read_text(encoding='utf-8'))
        def generate(plan):
            payload = dict(action='recommend', draws=data['draws'], plan=plan, evaluation=data['defaultEvaluation'])
            return json.loads(browser_request(json.dumps(payload)))['predictions']
        old = generate(dict(PLAN, modelVersion='auto', singleCount=0, compoundCount=1, blueCount=3))[0]
        new = generate(PLAN)
        self.assertEqual(len(new), 3)
        self.assertEqual(new, generate(PLAN))
        self.assertEqual(new[0]['redBalls'], old['redBalls'])
        self.assertEqual(sorted(n for p in new for n in p['blueBalls']), old['blueBalls'])
        self.assertEqual(len({n for p in new for n in p['redBalls']}), 18)
        self.assertTrue(all(len(p['ballDetails']) == 7 for p in new))
        with self.assertRaises(ValueError):
            generate(dict(PLAN, singleCount=4))

    def test_replay_matches_published_pre_draw_predictions(self):
        from coverage_v5 import replay
        draws = [core.SsqDraw(**d) for d in json.loads(DATA.read_text(encoding='utf-8'))['draws']]
        offset = next(i for i, d in enumerate(draws) if d.issue == '2026116')
        sample = draws[offset:]
        rows = replay(sample, 1)
        self.assertEqual(rows[0]['ensemble_fusion']['reds'], [[6, 11, 16, 19, 32, 33]])
        self.assertEqual(rows[0]['coverage_v5']['blues'], [5, 8, 15])
        self.assertEqual(rows[0]['compound_v6']['blues'], [10, 11, 14])
        self.assertEqual(rows[0]['compound_v6']['reds'], rows[0]['ensemble_fusion']['reds'])
        self.assertEqual(sample[0].blueBall, 12)
        self.assertFalse(rows[0]['compound_v6']['won'])
        changed = [core.SsqDraw(sample[0].issue, sample[0].date, [1, 2, 3, 4, 5, 6], 5), *sample[1:]]
        again = replay(changed, 1)
        for key in ('coverage_v5', 'ensemble_fusion'):
            self.assertEqual(rows[0][key]['reds'], again[0][key]['reds'])
            self.assertEqual(rows[0][key]['blues'], again[0][key]['blues'])
            self.assertEqual(again[0][key]['bets'], 3)
            self.assertTrue(again[0][key]['won'])
        self.assertEqual(again[0]['compound_v6']['blues'], rows[0]['compound_v6']['blues'])
        self.assertFalse(again[0]['compound_v6']['won'])
        self.assertEqual(core.settle_server_prediction(
            dict(redBalls=rows[0]['compound_v6']['reds'][0], blueBalls=rows[0]['compound_v6']['blues']),
            core.SsqDraw(sample[0].issue, sample[0].date, sample[0].redBalls, 14))['prizeAmount'], 5)


if __name__ == '__main__':
    unittest.main()
