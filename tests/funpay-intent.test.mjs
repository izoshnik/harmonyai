import test from 'node:test';
import assert from 'node:assert/strict';
import { planPluginRequest } from '../lib/chat-plugins.js';

const plan = task => planPluginRequest({ plugins: ['funpay'], task, previous: ['Настрой ответ на подтверждение заказа'] });

test('explicit review text produces one precise preview without asking for a command', async t => {
  const calls = t.mock.method(globalThis, 'fetch', async () => assert.fail('Unexpected network request'));
  for (const [task, rule, reply] of [
    ['@FunPay измени автоответ на отзыв 5 звезд: Спасибо за покупку! 💗*Название товара из описания*', 'review5', 'Спасибо за покупку! 💗$product'],
    ['Создай ответ на отзыв на одну звезду: «Что случилось?»', 'review1', 'Что случилось?'],
    ['Поменяй автоответ на отзывы 2★ — Спасибо\nНапишите нам', 'review2', 'Спасибо\nНапишите нам'],
    ['Обнови автоответ на отзыв три звезды: Спасибо за $stars!', 'review3', 'Спасибо за $stars!'],
    ['@Фанпей настрой ответ на отзыв 4 звезды: "Благодарю!"', 'review4', 'Благодарю!']
  ]) {
    assert.deepEqual(await plan(task), { question: '', steps: [{ action: 'funpay.automation.rule', args: { rule, reply } }] });
  }
  assert.equal(calls.mock.callCount(), 0);
});

test('ambiguous or private requests stay with the planner and never force a write', async t => {
  const old = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'test';
  t.after(() => { if (old === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = old; });
  t.mock.method(globalThis, 'fetch', async () => Response.json({ choices: [{ message: { content: '{"steps":[],"question":"Уточни текст"}' } }] }));
  for (const task of [
    'Не изменяй автоответ на отзыв 5 звезд: Спасибо',
    'Измени автоответ на отзыв 5 звезд:',
    'Измени автоответ на отзыв 5 звезд: Заказ *ссылка*',
    'Измени автоответ на отзыв 5 звезд: Отлично, а на 4 звезды: Спасибо',
    'Измени автоответ на отзыв 5 звезд: Придумай что-нибудь'
  ]) assert.deepEqual(await plan(task), { steps: [], question: 'Уточни текст' });
});
