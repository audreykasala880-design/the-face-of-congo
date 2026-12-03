import { existsSync } from 'node:fs';
import { join } from 'node:path';
import PDFDocument from 'pdfkit';

function formatTypes(typeModele) {
  if (Array.isArray(typeModele)) return typeModele.join(', ') || 'Non renseigné';
  if (typeof typeModele === 'string' && typeModele.trim()) {
    try {
      const parsed = JSON.parse(typeModele);
      if (Array.isArray(parsed)) return parsed.join(', ') || 'Non renseigné';
    } catch {
      return typeModele;
    }
  }
  return 'Non renseigné';
}

function drawSectionTitle(doc, title) {
  if (doc.y > 710) doc.addPage();
  doc.moveDown(0.7);
  doc.font('Helvetica-Bold').fontSize(12).fillColor('#846b1d').text(title.toUpperCase());
  const y = doc.y + 2;
  doc.moveTo(50, y).lineTo(545, y).lineWidth(0.75).strokeColor('#d5d7d2').stroke();
  doc.moveDown(0.5);
}

function drawField(doc, label, value) {
  if (doc.y > 745) doc.addPage();
  const displayValue = value !== null && value !== undefined && String(value).trim() !== ''
    ? String(value).trim()
    : 'Non renseigné';

  doc.font('Helvetica-Bold').fontSize(10).fillColor('#333333').text(`${label} : `, {
    continued: true,
    width: 495,
  });
  doc.font('Helvetica').fontSize(10).fillColor('#111111').text(displayValue, {
    width: 495,
  });
  doc.moveDown(0.25);
}

function drawParagraphField(doc, label, value) {
  if (doc.y > 720) doc.addPage();
  const displayValue = value !== null && value !== undefined && String(value).trim() !== ''
    ? String(value).trim()
    : 'Non renseigné';

  doc.font('Helvetica-Bold').fontSize(10).fillColor('#333333').text(`${label} :`, { width: 495 });
  doc.moveDown(0.15);
  doc.font('Helvetica').fontSize(10).fillColor('#111111').text(displayValue, {
    width: 495,
    align: 'left',
  });
  doc.moveDown(0.4);
}

/**
 * Génère un fichier PDF contenant toutes les informations du formulaire
 * ainsi que les photos soumises par le candidat.
 */
export function buildCandidatePdfBuffer(application, photos = [], { logoPath = null } = {}) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      margin: 50,
      info: {
        Title: `Candidature - ${application.prenom || ''} ${application.nom || ''}`.trim(),
        Author: 'The Face of Congo - Administration',
      },
    });

    const chunks = [];
    doc.on('data', (chunk) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    // En-tête du document
    const headerTop = 45;
    let textStartX = 50;
    if (logoPath && existsSync(logoPath)) {
      try {
        doc.image(logoPath, 50, headerTop, { fit: [52, 52] });
        textStartX = 114;
      } catch {
        // Ignorer si le logo ne peut pas être lu
      }
    }

    doc.font('Helvetica-Bold').fontSize(9).fillColor('#846b1d').text('KAZERT ÉVENT PRÉSENTE', textStartX, headerTop + 2);
    doc.font('Helvetica-Bold').fontSize(18).fillColor('#1a1a1a').text('THE FACE OF CONGO', textStartX, headerTop + 15);
    doc.font('Helvetica').fontSize(10).fillColor('#555555').text(
      `Dossier de candidature #${application.id} · Statut : ${application.statut || 'Reçue'}`,
      textStartX,
      headerTop + 37,
    );

    doc.y = Math.max(doc.y, headerTop + 62);
    doc.moveTo(50, doc.y).lineTo(545, doc.y).lineWidth(1.5).strokeColor('#846b1d').stroke();
    doc.moveDown(0.6);

    const fullName = `${application.prenom || ''} ${application.nom || ''} ${application.postnom || ''}`.trim();
    doc.font('Helvetica-Bold').fontSize(15).fillColor('#111111').text(fullName);
    doc.font('Helvetica').fontSize(9).fillColor('#666666').text(
      `Soumise le ${application.date_soumission || ''} (Enregistrée le ${application.cree_le || ''} UTC)`,
    );

    // Section 1
    drawSectionTitle(doc, '1. Informations Personnelles');
    drawField(doc, 'Nom', application.nom);
    drawField(doc, 'Postnom', application.postnom);
    drawField(doc, 'Prénom', application.prenom);
    drawField(doc, 'Sexe', application.sexe);
    drawField(doc, 'Téléphone / WhatsApp', application.telephone);

    // Section 2
    drawSectionTitle(doc, '2. Informations sur le Candidat');
    drawField(doc, 'Nom de scène / Pseudonyme', application.nom_scene);
    drawField(doc, 'Date de naissance', application.date_naissance);
    drawField(doc, 'Ville de résidence', application.ville);
    drawField(doc, 'Adresse e-mail', application.email);
    drawField(doc, 'Taille', application.taille ? `${application.taille} cm` : '');
    drawField(doc, 'Profession / Activité', application.profession);
    drawField(doc, 'Expérience en mannequinat', application.experience);
    drawField(doc, 'Type de modèle', formatTypes(application.type_modele));

    // Section 3
    drawSectionTitle(doc, '3. Participation au Concours');
    drawParagraphField(doc, 'Pourquoi souhaitez-vous participer ?', application.motivation);
    drawParagraphField(doc, 'Votre motivation et vos qualités', application.qualites);

    // Section 4
    drawSectionTitle(doc, '4. Engagement du Candidat');
    drawField(doc, 'Signature', application.signature);
    drawField(doc, 'Date de soumission', application.date_soumission);

    // Section 5 : Photos
    if (photos.length > 0) {
      doc.addPage();
      drawSectionTitle(doc, '5. Photos du Candidat');

      for (const photo of photos) {
        if (doc.y > 470) {
          doc.addPage();
        }
        doc.font('Helvetica-Bold').fontSize(11).fillColor('#333333').text(photo.label);
        doc.moveDown(0.3);

        if (photo.buffer) {
          try {
            const boxY = doc.y;
            doc.image(photo.buffer, 50, boxY, { fit: [480, 260] });
            doc.y = boxY + 270;
          } catch (error) {
            doc.font('Helvetica-Oblique').fontSize(9).fillColor('#8c2f21')
              .text(`Impossible d'intégrer cette image dans le PDF (${error.message}).`);
            doc.moveDown(0.8);
          }
        } else {
          doc.font('Helvetica-Oblique').fontSize(9).fillColor('#8c2f21')
            .text(photo.error || 'Photo indisponible.');
          doc.moveDown(0.8);
        }
      }
    }

    doc.end();
  });
}

export function defaultLogoPath(baseDir) {
  return join(baseDir, 'icons', 'IMG-20261203-WA0009.jpg');
}
