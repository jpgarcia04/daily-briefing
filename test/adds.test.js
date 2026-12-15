import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addsToTitle } from '../src/lib/adds.js';

const META = 'Una caída mundial de Meta deja sin servicio a Instagram, WhatsApp y Facebook';
const MALAGA = 'Larrubia y Alfonso Herrero, bajas para el duelo ante el CE Europa';
const DEEPSEEK = 'DeepSeek lanza v4.1‑Flash‑1214, modelo de IA de alto rendimiento';

test('adds: the headline said again with other words does not count', () => {
  assert.equal(addsToTitle('Instagram, WhatsApp y Facebook dejaron de funcionar en todo el mundo por una caída de Meta.', META), false);
  assert.equal(addsToTitle('Meta sufre una caída global que afecta a Instagram, WhatsApp y Facebook, dejando a millones de usuarios sin servicio.', META), false);
  assert.equal(addsToTitle('El Málaga no podrá contar con Larrubia ni con Alfonso Herrero en el partido contra el CE Europa.', MALAGA), false);
  assert.equal(addsToTitle('DeepSeek ha presentado v4.1-Flash-1214, un nuevo modelo de inteligencia artificial que ofrece un alto rendimiento.', DEEPSEEK), false);
  assert.equal(addsToTitle('', META), false);
});

test('adds: details the headline does not give count', () => {
  assert.equal(addsToTitle('Empezó hacia las 18:00 y duró unas tres horas; Meta lo atribuye a un cambio de configuración.', META), true);
  assert.equal(addsToTitle('Larrubia (rotura fibrilar) y Herrero (sanción) se pierden el partido del martes; Carlos López irá a portería.', MALAGA), true);
  assert.equal(addsToTitle('Es más rápido que v4, con contexto de 256K tokens; cuesta 0,10 dólares por millón y ya está en su API.', DEEPSEEK), true);
});
