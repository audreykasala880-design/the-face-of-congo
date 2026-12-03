import 'dotenv/config';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import session from 'express-session';
import { rateLimit } from 'express-rate-limit';
import helmet from 'helmet';
import multer from 'multer';
import mysql from 'mysql2/promise';
import nodemailer from 'nodemailer';
import { cloudinaryStorage, CloudinaryUnavailableError } from './cloudinary-storage.js';
import { buildCandidatePdfBuffer, defaultLogoPath } from './candidate-pdf.js';
import {
  sendAcceptanceEmail,
  sendGeneralEmail,
  getMailSender,
  createMailTransport,
  sendEmailViaBrevo,
  sendEmailViaResend,
} from './candidate-notifications.js';
import { createCsrfToken, verifyCsrfToken } from './csrf.js';
import { MySQLSessionStore } from './mysql-session-store.js';
import { configureProxyTrust } from './proxy-config.js';
import { normalizeApplication, ValidationError } from './validation.js';

const directory = dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || (process.env.NODE_ENV === 'production' ? '0.0.0.0' : '127.0.0.1');
const databaseOptions = {
  host: process.env.MYSQL_HOST,
  port: Number(process.env.MYSQL_PORT || 3306),
  user: process.env.MYSQL_USER,
  password: process.env.MYSQL_PASSWORD,
  database: process.env.MYSQL_DATABASE,
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,
  connectTimeout: 10000,
  enableKeepAlive: true,
  keepAliveInitialDelay: 10000,
  dateStrings: true,
  timezone: 'Z',
  ...(process.env.MYSQL_SSL_CA_BASE64
    ? { ssl: { ca: Buffer.from(process.env.MYSQL_SSL_CA_BASE64, 'base64'), rejectUnauthorized: true } }
    : process.env.MYSQL_SSL === 'true' ? { ssl: { rejectUnauthorized: true } } : {}),
};

function ensureConfiguration() {
  const localPasswordlessRoot = process.env.NODE_ENV !== 'production'
    && process.env.MYSQL_HOST === '127.0.0.1'
    && process.env.MYSQL_USER === 'root'
    && process.env.MYSQL_PASSWORD === '';
  const missing = ['MYSQL_HOST', 'MYSQL_USER', 'MYSQL_PASSWORD', 'MYSQL_DATABASE', 'ADMIN_USERNAME', 'ADMIN_PASSWORD', 'SESSION_SECRET']
    .filter((name) => !process.env[name] && !(name === 'MYSQL_PASSWORD' && localPasswordlessRoot));
  if (missing.length) {
    throw new Error(`Variables d’environnement manquantes : ${missing.join(', ')}`);
  }
  if (process.env.ADMIN_PASSWORD.length < 12) {
    throw new Error('ADMIN_PASSWORD doit contenir au moins 12 caractères.');
  }
  if (process.env.SESSION_SECRET.length < 32) {
    throw new Error('SESSION_SECRET doit contenir au moins 32 caractères.');
  }
  if (process.env.NODE_ENV === 'production' && !process.env.CLOUDINARY_URL) {
    throw new Error('CLOUDINARY_URL est obligatoire en production.');
  }
}

function safeEqual(first, second) {
  const firstBuffer = Buffer.from(first);
  const secondBuffer = Buffer.from(second);
  return firstBuffer.length === secondBuffer.length && timingSafeEqual(firstBuffer, secondBuffer);
}

function regenerateSession(request) {
  return new Promise((resolve, reject) => {
    request.session.regenerate((error) => error ? reject(error) : resolve());
  });
}

function saveSession(request) {
  return new Promise((resolve, reject) => {
    request.session.save((error) => error ? reject(error) : resolve());
  });
}

function destroySession(request) {
  return new Promise((resolve, reject) => {
    request.session.destroy((error) => error ? reject(error) : resolve());
  });
}

function requireCsrf(request, response, next) {
  const provided = request.get('x-csrf-token') || '';
  const origin = request.get('origin');
  const fetchSite = request.get('sec-fetch-site');
  let originMatches = fetchSite !== 'cross-site';
  if (origin) {
    try {
      const requestOrigin = new URL(`${request.protocol}://${request.get('host')}`).origin;
      originMatches = origin === requestOrigin && fetchSite !== 'cross-site';
    } catch {
      originMatches = false;
    }
  }
  if (!originMatches || !verifyCsrfToken(provided, process.env.SESSION_SECRET)) {
    return response.status(403).json({ error: 'Requête expirée. Rechargez la page et réessayez.' });
  }
  next();
}

function requireAdmin(request, response, next) {
  if (request.session.adminAuthenticated !== true) {
    return response.status(401).json({ error: 'Authentification requise.' });
  }
  next();
}

const pool = mysql.createPool(databaseOptions);
const sessionStore = new MySQLSessionStore(pool);
const mailTransport = createMailTransport();

if (mailTransport) {
  mailTransport.verify().then(() => {
    console.log('Connexion SMTP vérifiée avec succès.');
  }).catch((error) => {
    console.warn(`Attention: la configuration SMTP ne peut pas se connecter au serveur : ${error.message}`);
  });
}

const app = express();
app.disable('x-powered-by');
configureProxyTrust(app);
app.use(helmet());
app.use(express.json({ limit: '32kb' }));
app.use(session({
  name: 'face.sid',
  secret: process.env.SESSION_SECRET || 'configuration-invalide',
  store: sessionStore,
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'strict',
    maxAge: 8 * 60 * 60 * 1000,
  },
}));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 3, fields: 24, fieldSize: 10 * 1024 },
});
const parsePhotos = upload.fields([
  { name: 'photo_portrait', maxCount: 1 },
  { name: 'photo_pied', maxCount: 1 },
  { name: 'photo_artistique', maxCount: 1 },
]);
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'Trop de tentatives. Réessayez dans quelques minutes.' },
});

const applicationLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'Trop de soumissions reçues depuis cette connexion. Veuillez patienter quelques minutes.' },
});

app.get('/', (request, response) => response.sendFile(join(directory, 'index.html')));
app.get('/admin', (request, response) => {
  response.set('Cache-Control', 'no-store, no-cache, must-revalidate');
  response.sendFile(join(directory, 'admin.html'));
});
app.get('/admin.html', (request, response) => {
  response.set('Cache-Control', 'no-store, no-cache, must-revalidate');
  response.sendFile(join(directory, 'admin.html'));
});
app.get('/style.css', (request, response) => {
  response.set('Cache-Control', 'public, max-age=86400, stale-while-revalidate=3600');
  response.sendFile(join(directory, 'style.css'));
});
app.get('/app.js', (request, response) => {
  response.set('Cache-Control', 'no-cache, must-revalidate');
  response.sendFile(join(directory, 'app.js'));
});
app.get('/admin.js', (request, response) => {
  response.set('Cache-Control', 'no-store, no-cache, must-revalidate');
  response.sendFile(join(directory, 'admin.js'));
});
app.get('/pwa.js', (request, response) => {
  response.set('Cache-Control', 'public, max-age=86400, stale-while-revalidate=3600');
  response.sendFile(join(directory, 'pwa.js'));
});
app.get('/icons/IMG-20261203-WA0009.jpg', (request, response) => {
  response.set('Cache-Control', 'public, max-age=86400, stale-while-revalidate=3600');
  response.sendFile(join(directory, 'icons', 'IMG-20261203-WA0009.jpg'));
});
app.get('/logo.svg', (request, response) => {
  response.set('Cache-Control', 'public, max-age=86400, stale-while-revalidate=3600');
  response.sendFile(join(directory, 'icons', 'IMG-20261203-WA0009.jpg'));
});
app.get('/manifest.webmanifest', (request, response) => {
  response.set('Cache-Control', 'public, max-age=86400, stale-while-revalidate=3600');
  response.sendFile(join(directory, 'manifest.webmanifest'));
});
app.get('/icons/app-icon.svg', (request, response) => {
  response.set('Cache-Control', 'public, max-age=86400, stale-while-revalidate=3600');
  response.sendFile(join(directory, 'icons', 'IMG-20261203-WA0009.jpg'));
});
app.get('/service-worker.js', (request, response) => {
  response.set('Cache-Control', 'no-store, no-cache, must-revalidate');
  response.set('Service-Worker-Allowed', '/');
  response.sendFile(join(directory, 'service-worker.js'));
});

app.get('/health', async (request, response, next) => {
  try {
    await pool.query('SELECT 1');
    response.json({ status: 'ok' });
  } catch (error) {
    next(error);
  }
});

app.get('/api/csrf', (request, response) => {
  response.set('Cache-Control', 'no-store');
  response.json({ csrfToken: createCsrfToken(process.env.SESSION_SECRET) });
});

app.post('/api/admin/login', loginLimiter, requireCsrf, async (request, response, next) => {
  try {
    const { username, password } = request.body ?? {};
    const valid = typeof username === 'string'
      && typeof password === 'string'
      && safeEqual(username, process.env.ADMIN_USERNAME)
      && safeEqual(password, process.env.ADMIN_PASSWORD);

    if (!valid) return response.status(401).json({ error: 'Identifiant ou mot de passe incorrect.' });

    await regenerateSession(request);
    request.session.adminAuthenticated = true;
    await saveSession(request);
    response.set('Cache-Control', 'no-store');
    response.json({ csrfToken: createCsrfToken(process.env.SESSION_SECRET) });
  } catch (error) {
    next(error);
  }
});

app.post('/api/admin/logout', requireCsrf, requireAdmin, async (request, response, next) => {
  try {
    await destroySession(request);
    response.clearCookie('face.sid', {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'strict',
    });
    response.status(204).end();
  } catch (error) {
    next(error);
  }
});

app.get('/api/admin/applications', requireAdmin, async (request, response, next) => {
  try {
    response.set('Cache-Control', 'no-store');
    const [applications] = await pool.query(`
      SELECT id, nom, postnom, prenom, sexe, telephone, nom_scene, date_naissance,
             ville, email, taille, profession, experience, type_modele, motivation,
             qualites, signature, date_soumission, statut, cree_le,
             (photo_artistique_public_id IS NOT NULL OR photo_artistique IS NOT NULL) AS a_photo_artistique
      FROM candidatures
      ORDER BY cree_le DESC, id DESC
    `);
    const normalizedApplications = applications.map((application) => ({
      ...application,
      type_modele: typeof application.type_modele === 'string'
        ? JSON.parse(application.type_modele)
        : application.type_modele,
      a_photo_artistique: Boolean(application.a_photo_artistique),
    }));
    const [statusRows] = await pool.query('SELECT statut, COUNT(*) AS total FROM candidatures GROUP BY statut');
    const counts = { total: 0, 'Reçue': 0, 'En cours': 0, 'Acceptée': 0, 'Refusée': 0 };
    const [[totalRow]] = await pool.query('SELECT COUNT(*) AS total FROM candidatures');
    counts.total = Number(totalRow.total);
    for (const row of statusRows) {
      if (Object.hasOwn(counts, row.statut)) counts[row.statut] = Number(row.total);
    }
    response.json({ applications: normalizedApplications, counts });
  } catch (error) {
    next(error);
  }
});

app.post('/api/admin/applications/:id/status', requireCsrf, requireAdmin, async (request, response, next) => {
  let connection;
  try {
    const id = Number(request.params.id);
    const { statut } = request.body ?? {};
    const statuses = ['Reçue', 'En cours', 'Acceptée', 'Refusée'];
    if (!Number.isSafeInteger(id) || id < 1 || !statuses.includes(statut)) {
      return response.status(400).json({ error: 'La mise à jour du statut est invalide.' });
    }

    connection = await pool.getConnection();
    await connection.beginTransaction();
    const [rows] = await connection.execute(
      'SELECT nom, prenom, email, statut FROM candidatures WHERE id = ? FOR UPDATE',
      [id],
    );
    if (!rows.length) {
      await connection.rollback();
      return response.status(404).json({ error: 'Candidature introuvable.' });
    }

    const candidate = rows[0];
    await connection.execute('UPDATE candidatures SET statut = ? WHERE id = ?', [statut, id]);
    await connection.commit();

    let acceptanceEmailSent = null;
    let emailError = null;

    if (statut === 'Acceptée') {
      const transport = mailTransport || createMailTransport();
      if (!transport) {
        acceptanceEmailSent = false;
        emailError = 'Service SMTP non configuré sur le serveur Render (renseignez SMTP_HOST, SMTP_USER, SMTP_PASSWORD dans l’onglet Environment de Render).';
        console.warn(`[SMTP] Candidature ${id} acceptée mais SMTP non configuré.`);
      } else if (!candidate.email || !candidate.email.trim()) {
        acceptanceEmailSent = false;
        emailError = 'La candidature ne contient pas d’adresse e-mail valide.';
      } else {
        try {
          const sender = getMailSender();
          if (!sender) {
            acceptanceEmailSent = false;
            emailError = 'Expéditeur SMTP non défini (veuillez configurer SMTP_FROM ou SMTP_USER).';
          } else {
            acceptanceEmailSent = await sendAcceptanceEmail({
              transport,
              from: sender,
              candidate,
            });
            if (acceptanceEmailSent) {
              console.log(`[SMTP] E-mail de validation envoyé avec succès à ${candidate.email} (candidature ${id}).`);
            } else {
              emailError = 'L’envoi de l’e-mail a échoué.';
            }
          }
        } catch (err) {
          acceptanceEmailSent = false;
          emailError = err.message || 'Erreur lors de l’envoi de l’e-mail.';
          console.error(`[SMTP] Courriel non envoyé pour candidature ${id}:`, err);
        }
      }
    }
    response.json({ updated: true, acceptanceEmailSent, emailError });
  } catch (error) {
    if (connection) await connection.rollback().catch(() => {});
    next(error);
  } finally {
    connection?.release();
  }
});

app.post('/api/admin/test-smtp', requireCsrf, requireAdmin, async (request, response) => {
  const to = request.body?.to || process.env.ADMIN_NOTIFICATION_EMAIL || process.env.SMTP_USER;
  if (!to) {
    return response.status(400).json({
      error: 'Aucune adresse de destination trouvée (ADMIN_NOTIFICATION_EMAIL ou SMTP_USER manquant).',
    });
  }
  const sender = getMailSender();

  // 1. Tester l'API Brevo si configurée (HTTPS port 443 - débloqué sur Render Free Tier)
  if (process.env.BREVO_API_KEY?.trim()) {
    try {
      const brevoRes = await sendEmailViaBrevo({
        apiKey: process.env.BREVO_API_KEY,
        from: sender,
        to,
        subject: 'Test Brevo API - The Face of Congo',
        text: 'L’API Brevo (HTTPS port 443) fonctionne parfaitement sur Render !',
        html: '<div style="font-family: sans-serif; padding: 20px; border: 1px solid #10b981; border-radius: 8px;"><h3 style="color: #059669; margin-top: 0;">API Brevo Connectée avec succès</h3><p>Ce message confirme que votre serveur Render parvient à envoyer des e-mails sans blocage de port via l’API HTTPS de Brevo.</p></div>',
      });
      return response.json({
        success: true,
        to,
        sender,
        messageId: brevoRes?.messageId,
        provider: 'Brevo (API HTTPS)',
      });
    } catch (err) {
      console.error('[Brevo Test Error]', err);
      return response.status(500).json({ error: `Échec API Brevo : ${err.message}` });
    }
  }

  // 2. Tester l'API Resend si configurée (HTTPS port 443 - débloqué sur Render Free Tier)
  if (process.env.RESEND_API_KEY?.trim()) {
    try {
      await sendEmailViaResend({
        apiKey: process.env.RESEND_API_KEY,
        from: sender,
        to,
        subject: 'Test Resend API - The Face of Congo',
        text: 'L’API Resend (HTTPS port 443) fonctionne parfaitement sur Render !',
        html: '<div style="font-family: sans-serif; padding: 20px; border: 1px solid #10b981; border-radius: 8px;"><h3 style="color: #059669; margin-top: 0;">API Resend Connectée avec succès</h3><p>Ce message confirme que votre serveur Render parvient à envoyer des e-mails sans blocage de port via l’API HTTPS de Resend.</p></div>',
      });
      return response.json({ success: true, to, sender, provider: 'Resend (API HTTPS)' });
    } catch (err) {
      console.error('[Resend Test Error]', err);
      return response.status(500).json({ error: `Échec API Resend : ${err.message}` });
    }
  }

  // 3. Tester le transport SMTP standard
  const transport = mailTransport || createMailTransport();
  if (!transport) {
    return response.status(400).json({
      error: 'Aucun service d’e-mail configuré. Sur l’offre gratuite de Render, les ports SMTP classiques (25, 465, 587) sont bloqués. Ajoutez BREVO_API_KEY dans Render Environment ou renseignez vos variables SMTP.',
    });
  }

  try {
    await transport.verify();
    await transport.sendMail({
      from: sender,
      to,
      subject: 'Test SMTP Production - The Face of Congo',
      text: 'Le serveur de production est correctement configuré et connecté au service SMTP !',
      html: '<div style="font-family: Arial, sans-serif; padding: 20px; border: 1px solid #10b981; border-radius: 8px;"><h3 style="color: #059669; margin-top: 0;">Connexion SMTP validée</h3><p>Ce message confirme que votre serveur Render parvient à communiquer avec votre messagerie SMTP et est prêt à envoyer les e-mails de validation.</p></div>',
    });
    response.json({ success: true, to, sender, provider: 'SMTP' });
  } catch (error) {
    console.error('[SMTP Test Error]', error);
    let message = error.message;
    if (error.code === 'ETIMEDOUT' || error.message?.includes('timeout')) {
      message = 'Connection timeout. L’offre gratuite de Render bloque le trafic sortant sur les ports SMTP 25, 465 et 587. Pour contourner ce blocage sans payer, utilisez l’API gratuite de Brevo (ajoutez BREVO_API_KEY dans Render) qui passe par HTTPS (port 443).';
    }
    response.status(500).json({ error: `Échec du test SMTP : ${message}` });
  }
});

app.delete('/api/admin/applications/:id', requireCsrf, requireAdmin, async (request, response, next) => {
  let connection;
  try {
    const id = Number(request.params.id);
    if (!Number.isSafeInteger(id) || id < 1) {
      return response.status(400).json({ error: 'Identifiant de candidature invalide.' });
    }

    connection = await pool.getConnection();
    await connection.beginTransaction();
    const [rows] = await connection.execute(`
      SELECT photo_portrait_public_id, photo_pied_public_id, photo_artistique_public_id
      FROM candidatures
      WHERE id = ?
      FOR UPDATE
    `, [id]);
    if (!rows.length) {
      await connection.rollback();
      return response.status(404).json({ error: 'Candidature introuvable.' });
    }

    const publicIds = Object.values(rows[0]).filter(Boolean);
    await connection.execute('DELETE FROM candidatures WHERE id = ?', [id]);
    await connection.commit();
    connection.release();
    connection = null;

    const cleanupResults = await Promise.allSettled(publicIds.map((publicId) => cloudinaryStorage.deleteAsset(publicId)));
    const photoCleanupPending = cleanupResults.some((result) => result.status === 'rejected');
    if (photoCleanupPending) {
      console.error(`Nettoyage Cloudinary incomplet après suppression de la candidature ${id}`);
    }
    response.json({ deleted: true, photoCleanupPending });
  } catch (error) {
    if (connection) await connection.rollback().catch(() => {});
    next(error);
  } finally {
    connection?.release();
  }
});

app.get('/api/admin/applications/:id/photos/:type', requireAdmin, async (request, response, next) => {
  const photoColumns = {
    portrait: ['photo_portrait_public_id', 'photo_portrait_format', 'photo_portrait', 'photo_portrait_mime'],
    pied: ['photo_pied_public_id', 'photo_pied_format', 'photo_pied', 'photo_pied_mime'],
    artistique: ['photo_artistique_public_id', 'photo_artistique_format', 'photo_artistique', 'photo_artistique_mime'],
  };
  const columns = photoColumns[request.params.type];
  const id = Number(request.params.id);
  if (!columns || !Number.isSafeInteger(id) || id < 1) {
    return response.status(404).json({ error: 'Photo introuvable.' });
  }

  try {
    const [rows] = await pool.execute(
      `SELECT ${columns[0]} AS public_id, ${columns[1]} AS format, ${columns[2]} AS legacy_image, ${columns[3]} AS legacy_mime FROM candidatures WHERE id = ?`,
      [id],
    );
    if (!rows.length || (!rows[0].public_id && !rows[0].legacy_image)) {
      return response.status(404).json({ error: 'Photo introuvable.' });
    }
    if (rows[0].public_id) {
      const signedUrl = cloudinaryStorage.privateDownloadUrl(rows[0].public_id, rows[0].format);
      let imageResponse;
      try {
        imageResponse = await fetch(signedUrl);
      } catch (fetchErr) {
        return response.status(502).json({ error: 'Impossible de récupérer la photo depuis Cloudinary.' });
      }
      if (!imageResponse.ok) {
        return response.status(502).json({ error: `Cloudinary a retourné une erreur: ${imageResponse.status}` });
      }
      const contentType = imageResponse.headers.get('content-type') || `image/${rows[0].format || 'jpeg'}`;
      response.set({
        'Content-Type': contentType,
        'Content-Disposition': `inline; filename="candidature-${id}-${request.params.type}.${rows[0].format || 'jpg'}"`,
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      const { Readable } = await import('node:stream');
      Readable.fromWeb(imageResponse.body).pipe(response);
      return;
    }
    response.set({
      'Content-Type': rows[0].legacy_mime,
      'Content-Length': rows[0].legacy_image.length,
      'Content-Disposition': `inline; filename="candidature-${id}-${request.params.type}"`,
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    response.end(rows[0].legacy_image);
  } catch (error) {
    next(error);
  }
});

async function loadPhotoBufferForPdf(publicId, format, legacyImage) {
  if (publicId) {
    const targetFormat = format === 'webp' ? 'jpg' : (format || 'jpg');
    const signedUrl = cloudinaryStorage.privateDownloadUrl(publicId, targetFormat);
    const imageResponse = await fetch(signedUrl);
    if (!imageResponse.ok) {
      throw new Error(`Erreur Cloudinary (${imageResponse.status})`);
    }
    return Buffer.from(await imageResponse.arrayBuffer());
  }
  if (legacyImage) {
    return Buffer.isBuffer(legacyImage) ? legacyImage : Buffer.from(legacyImage);
  }
  return null;
}

app.get('/api/admin/applications/:id/pdf', requireAdmin, async (request, response, next) => {
  const id = Number(request.params.id);
  if (!Number.isSafeInteger(id) || id < 1) {
    return response.status(404).json({ error: 'Candidature introuvable.' });
  }

  try {
    const [rows] = await pool.execute(`
      SELECT id, nom, postnom, prenom, sexe, telephone, nom_scene, date_naissance,
             ville, email, taille, profession, experience, type_modele, motivation,
             qualites, signature, date_soumission, statut, cree_le,
             photo_portrait_public_id, photo_portrait_format, photo_portrait,
             photo_pied_public_id, photo_pied_format, photo_pied,
             photo_artistique_public_id, photo_artistique_format, photo_artistique
      FROM candidatures
      WHERE id = ?
    `, [id]);

    if (!rows.length) {
      return response.status(404).json({ error: 'Candidature introuvable.' });
    }

    const application = rows[0];
    const photoSlots = [
      {
        label: 'Photo portrait du visage',
        publicId: application.photo_portrait_public_id,
        format: application.photo_portrait_format,
        legacy: application.photo_portrait,
      },
      {
        label: 'Photo en pied',
        publicId: application.photo_pied_public_id,
        format: application.photo_pied_format,
        legacy: application.photo_pied,
      },
      ...(application.photo_artistique_public_id || application.photo_artistique
        ? [{
            label: 'Photo artistique / professionnelle',
            publicId: application.photo_artistique_public_id,
            format: application.photo_artistique_format,
            legacy: application.photo_artistique,
          }]
        : []),
    ];

    const resolvedPhotos = await Promise.all(photoSlots.map(async (slot) => {
      try {
        const buffer = await loadPhotoBufferForPdf(slot.publicId, slot.format, slot.legacy);
        return { label: slot.label, buffer };
      } catch (error) {
        return { label: slot.label, buffer: null, error: `Impossible de charger la photo (${error.message}).` };
      }
    }));

    const pdfBuffer = await buildCandidatePdfBuffer(application, resolvedPhotos, {
      logoPath: defaultLogoPath(directory),
    });

    const rawSlug = `${application.prenom || ''}-${application.nom || ''}`
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'candidat';

    response.set({
      'Content-Type': 'application/pdf',
      'Content-Length': pdfBuffer.length,
      'Content-Disposition': `attachment; filename="candidature-${id}-${rawSlug}.pdf"`,
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    response.end(pdfBuffer);
  } catch (error) {
    next(error);
  }
});

app.post('/api/applications', applicationLimiter, requireCsrf, parsePhotos, async (request, response, next) => {
  let uploadedAssets;
  try {
    const { application, photos } = await normalizeApplication(request.body, request.files ?? {});
    uploadedAssets = await cloudinaryStorage.uploadApplicationPhotos(photos);
    await pool.execute(`
      INSERT INTO candidatures (
        nom, postnom, prenom, sexe, telephone, nom_scene, date_naissance,
        ville, email, taille, profession, experience, type_modele, motivation,
        qualites, signature, date_soumission,
        photo_portrait_public_id, photo_portrait_format, photo_pied_public_id,
        photo_pied_format, photo_artistique_public_id, photo_artistique_format
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [
      application.nom,
      application.postnom,
      application.prenom,
      application.sexe,
      application.telephone,
      application.nom_scene,
      application.date_naissance,
      application.ville,
      application.email,
      application.taille,
      application.profession,
      application.experience,
      JSON.stringify(application.type_modele),
      application.motivation,
      application.qualites,
      application.signature,
      application.date_soumission,
      uploadedAssets.portrait.publicId,
      uploadedAssets.portrait.format,
      uploadedAssets.pied.publicId,
      uploadedAssets.pied.format,
      uploadedAssets.artistique?.publicId ?? null,
      uploadedAssets.artistique?.format ?? null,
    ]);
    const adminRecipient = process.env.ADMIN_NOTIFICATION_EMAIL?.trim();
    if (adminRecipient) {
      const baseUrl = process.env.PUBLIC_BASE_URL || `${request.protocol}://${request.get('host')}`;
      sendGeneralEmail({
        to: adminRecipient,
        subject: 'Nouvelle candidature - The Face of Congo',
        text: `Une nouvelle candidature de ${application.prenom} ${application.nom} a été reçue. Consultez le dossier dans le tableau d’administration : ${baseUrl}/admin`,
        html: `<p>Une nouvelle candidature de <strong>${application.prenom} ${application.nom}</strong> a été reçue.</p><p><a href="${baseUrl}/admin">Consulter le dossier d’administration</a></p>`,
        transport: mailTransport,
      }).catch((error) => console.error(`[Notification Admin] E-mail non envoyé : ${error.message}`));
    }
    response.status(201).json({ message: 'Votre candidature a bien été enregistrée. Merci !' });
  } catch (error) {
    if (uploadedAssets) {
      await Promise.allSettled(Object.values(uploadedAssets)
        .filter(Boolean)
        .map((asset) => cloudinaryStorage.deleteAsset(asset.publicId)));
    }
    next(error);
  }
});

app.use((error, request, response, next) => {
  if (response.headersSent) return next(error);
  if (error instanceof ValidationError) {
    return response.status(error.statusCode).json({ error: error.message });
  }
  if (error instanceof CloudinaryUnavailableError) {
    return response.status(error.statusCode).json({ error: error.message });
  }
  if (error instanceof multer.MulterError) {
    const message = error.code === 'LIMIT_FILE_SIZE'
      ? 'Chaque photo doit peser au maximum 5 Mo.'
      : 'Les fichiers envoyés sont invalides.';
    return response.status(400).json({ error: message });
  }
  console.error(error);
  response.status(500).json({ error: 'Une erreur est survenue. Veuillez réessayer plus tard.' });
});

async function start() {
  ensureConfiguration();
  await pool.query('SELECT 1');
  const schema = await readFile(join(directory, 'schema.sql'), 'utf8');
  await pool.query(schema);
  const [columns] = await pool.query('SHOW COLUMNS FROM candidatures');
  const existingColumns = new Map(columns.map((column) => [column.Field, column.Null]));
  const cloudinaryColumns = [
    ['photo_portrait_public_id', 'VARCHAR(255) NULL'],
    ['photo_portrait_format', 'VARCHAR(16) NULL'],
    ['photo_pied_public_id', 'VARCHAR(255) NULL'],
    ['photo_pied_format', 'VARCHAR(16) NULL'],
    ['photo_artistique_public_id', 'VARCHAR(255) NULL'],
    ['photo_artistique_format', 'VARCHAR(16) NULL'],
  ];
  for (const [name, definition] of cloudinaryColumns) {
    if (!existingColumns.has(name)) {
      await pool.query(`ALTER TABLE candidatures ADD COLUMN ${name} ${definition}`);
    }
  }
  const legacyImageColumns = [
    ['photo_portrait', 'MEDIUMBLOB'],
    ['photo_portrait_mime', 'VARCHAR(32)'],
    ['photo_pied', 'MEDIUMBLOB'],
    ['photo_pied_mime', 'VARCHAR(32)'],
    ['photo_artistique', 'MEDIUMBLOB'],
    ['photo_artistique_mime', 'VARCHAR(32)'],
  ];
  for (const [name, type] of legacyImageColumns) {
    if (existingColumns.get(name) === 'NO') {
      await pool.query(`ALTER TABLE candidatures MODIFY COLUMN ${name} ${type} NULL`);
    }
  }
  await sessionStore.initialize();
  app.listen(port, host, () => {
    console.log(`The Face of Congo prêt sur http://${host}:${port}`);
  });
}

start().catch(async (error) => {
  console.error(`Démarrage impossible : ${error.message}`);
  await pool.end();
  sessionStore.close();
  process.exitCode = 1;
});