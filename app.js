const form = document.querySelector('#application-form');
const message = document.querySelector('#form-message');
const submitButton = form.querySelector('button[type="submit"]');
const defaultSubmitText = submitButton ? submitButton.textContent : 'Soumettre ma candidature';
let csrfToken = '';

function showMessage(text, kind) {
  message.textContent = text;
  message.className = `notice notice-${kind}`;
  message.hidden = false;
  message.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

async function refreshCsrfToken() {
  const response = await fetch('/api/csrf', { cache: 'no-store' });
  if (!response.ok) throw new Error('Le formulaire ne peut pas être chargé.');
  const result = await response.json();
  csrfToken = result.csrfToken;
  return csrfToken;
}

/**
 * Compresse et optimise une photo côté client via Canvas avant envoi.
 * Réduit le poids d'une photo de smartphone (de 5-15 Mo à ~150-250 Ko),
 * garantissant un envoi ultra-rapide sur mobile et évitant de saturer le serveur.
 */
function compressImage(file, { maxWidth = 1600, maxHeight = 1600, quality = 0.82 } = {}) {
  if (!file || !file.type || !file.type.startsWith('image/')) return Promise.resolve(file);

  return new Promise((resolve) => {
    // Si la photo fait déjà moins de 350 Ko en JPEG/WEBP, on la conserve telle quelle
    if (file.size < 350 * 1024 && (file.type === 'image/jpeg' || file.type === 'image/webp')) {
      return resolve(file);
    }

    const reader = new FileReader();
    reader.onerror = () => resolve(file);
    reader.onload = (event) => {
      const img = new Image();
      img.onerror = () => resolve(file);
      img.onload = () => {
        try {
          let { width, height } = img;
          if (!width || !height) return resolve(file);

          if (width > maxWidth || height > maxHeight) {
            if (width > height) {
              height = Math.round((height * maxWidth) / width);
              width = maxWidth;
            } else {
              width = Math.round((width * maxHeight) / height);
              height = maxHeight;
            }
          }

          const canvas = document.createElement('canvas');
          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext('2d');
          if (!ctx) return resolve(file);

          // Fond blanc pour les éventuelles images transparentes
          ctx.fillStyle = '#FFFFFF';
          ctx.fillRect(0, 0, width, height);
          ctx.drawImage(img, 0, 0, width, height);

          canvas.toBlob((blob) => {
            if (!blob) return resolve(file);
            if (blob.size >= file.size && file.size <= 5 * 1024 * 1024) {
              return resolve(file);
            }
            const cleanName = (file.name || 'photo').replace(/\.[^.]+$/, '') + '.jpg';
            try {
              const compressedFile = new File([blob], cleanName, {
                type: 'image/jpeg',
                lastModified: Date.now(),
              });
              resolve(compressedFile);
            } catch {
              resolve(blob);
            }
          }, 'image/jpeg', quality);
        } catch {
          resolve(file);
        }
      };
      img.src = event.target.result;
    };
    reader.readAsDataURL(file);
  });
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  message.hidden = true;
  submitButton.disabled = true;

  try {
    // 1. Optimisation des photos côté client
    submitButton.textContent = 'Optimisation des photos en cours...';
    const formData = new FormData(form);
    const photoFields = ['photo_portrait', 'photo_pied', 'photo_artistique'];

    for (const field of photoFields) {
      const input = form.querySelector(`[name="${field}"]`);
      const file = input?.files?.[0];
      if (file) {
        const compressed = await compressImage(file);
        formData.set(field, compressed, file.name.replace(/\.[^.]+$/, '.jpg'));
      }
    }

    // 2. Vérification du jeton CSRF
    if (!csrfToken) {
      await refreshCsrfToken();
    }

    // 3. Envoi au serveur avec gestion du timeout (60 secondes)
    submitButton.textContent = 'Envoi de votre candidature en cours...';

    async function sendApplication(token) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 60000);
      try {
        const response = await fetch('/api/applications', {
          method: 'POST',
          headers: { 'X-CSRF-Token': token },
          body: formData,
          signal: controller.signal,
        });
        clearTimeout(timer);
        return response;
      } catch (err) {
        clearTimeout(timer);
        if (err.name === 'AbortError') {
          throw new Error('Le délai d’attente a été dépassé. Vérifiez votre connexion Internet et réessayez.');
        }
        throw err;
      }
    }

    let response = await sendApplication(csrfToken);

    // Si le jeton CSRF a expiré entretemps (403), rafraîchir et réitérer une fois automatiquement
    if (response.status === 403) {
      await refreshCsrfToken();
      response = await sendApplication(csrfToken);
    }

    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(result.error || 'La candidature n’a pas pu être envoyée.');
    }

    form.reset();
    showMessage(result.message || 'Votre candidature a bien été enregistrée. Merci !', 'success');
  } catch (error) {
    showMessage(error.message || 'Une erreur réseau est survenue. Veuillez vérifier votre connexion.', 'error');
  } finally {
    submitButton.disabled = false;
    submitButton.textContent = defaultSubmitText;
  }
});

refreshCsrfToken().catch((error) => showMessage(error.message, 'error'));
