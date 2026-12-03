import test from 'node:test';
import assert from 'node:assert/strict';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildCandidatePdfBuffer, defaultLogoPath } from './candidate-pdf.js';

const tinyPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/r9sAAAAASUVORK5CYII=',
  'base64',
);

const sampleApplication = {
  id: 42,
  nom: 'Kabila',
  postnom: 'Mwanza',
  prenom: 'Amina',
  sexe: 'Femme',
  telephone: '+243810000000',
  nom_scene: 'Amina K',
  date_naissance: '2000-05-12',
  ville: 'Kinshasa',
  email: 'amina@example.com',
  taille: 175,
  profession: 'Étudiante',
  experience: 'Oui',
  type_modele: ['Mode', 'Artistique'],
  motivation: 'Représenter la culture congolaise.',
  qualites: 'Ponctuelle, déterminée et créative.',
  signature: 'Amina Kabila',
  date_soumission: '2026-12-03',
  statut: 'Reçue',
  cree_le: '2026-12-03 18:00:00',
};

test('génère un PDF valide contenant les informations et photos du candidat', async () => {
  const dir = dirname(fileURLToPath(import.meta.url));
  const pdfBuffer = await buildCandidatePdfBuffer(
    sampleApplication,
    [
      { label: 'Photo portrait du visage', buffer: tinyPng },
      { label: 'Photo en pied', buffer: tinyPng },
    ],
    { logoPath: defaultLogoPath(dir) },
  );

  assert.ok(Buffer.isBuffer(pdfBuffer));
  assert.ok(pdfBuffer.length > 1000);
  assert.equal(pdfBuffer.subarray(0, 5).toString('ascii'), '%PDF-');
});

test('génère quand même un PDF si une photo est indisponible ou corrompue', async () => {
  const pdfBuffer = await buildCandidatePdfBuffer(sampleApplication, [
    { label: 'Photo portrait du visage', buffer: Buffer.from('not-an-image') },
    { label: 'Photo en pied', buffer: null, error: 'Photo absente' },
  ]);

  assert.ok(Buffer.isBuffer(pdfBuffer));
  assert.equal(pdfBuffer.subarray(0, 5).toString('ascii'), '%PDF-');
});
