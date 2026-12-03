/*
  Notify Me for sold-out products.

  - Any element with data-notify-me opens the popup in snippets/notify-me.liquid.
    It reads data-variant-id, data-product-title, data-variant-title, data-image, data-source.
  - On submit, two calls go to Klaviyo's client API with the store's public key
    (theme settings > Notify Me (Klaviyo)):
      1. a back-in-stock subscription for the exact Shopify variant, which triggers
         Klaviyo's "Subscribed to Back in Stock" flow when it is restocked;
      2. a subscription to the Notify Me list.
  - <notify-me-product> (snippets/notify-me-product.liquid) shows the button on product
    pages only while the selected variant is sold out.
*/
(() => {
  if (window.NotifyMe) return;

  const KLAVIYO_REVISION = '2024-10-15';
  const STORAGE_KEY = 'notify-me:variants';
  const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
  const REQUEST_TIMEOUT_MS = 12000;

  /* ---------- Remember which variants this shopper already signed up for ---------- */
  const signedUp = new Set(readStored());

  function readStored() {
    try {
      const value = JSON.parse(window.localStorage.getItem(STORAGE_KEY));
      return Array.isArray(value) ? value.map(String) : [];
    } catch (error) {
      return [];
    }
  }

  function remember(variantId) {
    signedUp.add(String(variantId));
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(Array.from(signedUp).slice(-50)));
    } catch (error) {
      /* storage blocked: the in-memory set still covers this visit */
    }
  }

  window.NotifyMe = {
    isSignedUp: (variantId) => signedUp.has(String(variantId)),
  };

  /* ---------- Product page button ---------- */
  if (!customElements.get('notify-me-product')) {
    customElements.define(
      'notify-me-product',
      class NotifyMeProduct extends HTMLElement {
        connectedCallback() {
          this.button = this.querySelector('[data-notify-me]');
          this.noteWhat = this.querySelector('[data-notify-me-note-what]');
          this.container = this.closest('.product-form__buttons');
          this.form = document.getElementById(this.dataset.formId) || this.closest('form');
          this.variants = {};
          try {
            this.variants = JSON.parse(this.querySelector('[data-notify-me-variants]').textContent);
          } catch (error) {
            console.warn('[Notify Me] Could not read variant data.', error);
          }

          this.update = this.update.bind(this);

          // The theme disables the Add to Cart button and swaps its text on every variant change,
          // after it has updated the hidden variant id input, so watching the button catches them all.
          const addButton = this.form && this.form.querySelector('[name="add"]');
          if (addButton) {
            this.observer = new MutationObserver(this.update);
            this.observer.observe(addButton, {
              attributes: true,
              attributeFilter: ['disabled'],
              childList: true,
              characterData: true,
              subtree: true,
            });
          }
          const pubsub = window.FoxTheme && window.FoxTheme.pubsub;
          if (pubsub && pubsub.PUB_SUB_EVENTS && pubsub.PUB_SUB_EVENTS.variantChange) {
            this.unsubscribe = pubsub.subscribe(pubsub.PUB_SUB_EVENTS.variantChange, this.update);
          }
          document.addEventListener('notify-me:signed-up', this.update);

          this.update();
        }

        disconnectedCallback() {
          if (this.observer) this.observer.disconnect();
          if (typeof this.unsubscribe === 'function') this.unsubscribe();
          document.removeEventListener('notify-me:signed-up', this.update);
        }

        currentVariantId() {
          const input = this.form && this.form.querySelector('input[name="id"]');
          return input ? input.value : this.button.dataset.variantId;
        }

        update() {
          if (!this.button) return;
          const id = String(this.currentVariantId() || '');
          const variant = this.variants[id];
          const soldOut = Boolean(variant) && variant.available === false;

          this.hidden = !soldOut;
          if (this.container) this.container.classList.toggle('notify-me-active', soldOut);
          if (!variant) return;

          this.button.dataset.variantId = id;
          this.button.dataset.variantTitle = variant.title || '';
          if (variant.image) this.button.dataset.image = variant.image;
          if (this.noteWhat) this.noteWhat.textContent = variant.title || this.button.dataset.productTitle || 'This item';
          this.button.classList.toggle('is-subscribed', signedUp.has(id));
        }
      }
    );
  }

  /* ---------- Popup ---------- */
  const dialog = document.getElementById('NotifyMeDialog');
  if (!dialog) return;

  const el = {
    form: dialog.querySelector('[data-notify-me-form]'),
    input: dialog.querySelector('#NotifyMeEmail'),
    error: dialog.querySelector('#NotifyMeError'),
    submit: dialog.querySelector('[data-notify-me-submit]'),
    image: dialog.querySelector('[data-notify-me-image]'),
    name: dialog.querySelector('[data-notify-me-name]'),
    variant: dialog.querySelector('[data-notify-me-variant]'),
    what: dialog.querySelector('[data-notify-me-what]'),
    doneEmail: dialog.querySelector('[data-notify-me-done-email]'),
    doneWhat: dialog.querySelector('[data-notify-me-done-what]'),
    stepForm: dialog.querySelector('[data-notify-me-step="form"]'),
    stepDone: dialog.querySelector('[data-notify-me-step="done"]'),
  };
  let current = null;
  let busy = false;

  function describe(item) {
    return item.variantTitle ? `${item.productTitle} in ${item.variantTitle}` : item.productTitle;
  }

  function showStep(step) {
    el.stepForm.hidden = step !== 'form';
    el.stepDone.hidden = step !== 'done';
  }

  function showError(message) {
    el.error.textContent = message;
    el.error.hidden = false;
    el.input.setAttribute('aria-invalid', 'true');
    el.input.focus();
  }

  function clearError() {
    el.error.hidden = true;
    el.error.textContent = '';
    el.input.removeAttribute('aria-invalid');
  }

  function setBusy(value) {
    busy = value;
    el.submit.setAttribute('aria-busy', String(value));
    el.submit.querySelector('span').textContent = value ? 'One moment…' : 'Notify me';
  }

  function open(trigger) {
    const data = trigger.dataset;
    if (!data.variantId) return;
    current = {
      variantId: String(data.variantId),
      productTitle: data.productTitle || 'This item',
      variantTitle: data.variantTitle || '',
      image: data.image || '',
      source: data.source || 'Website',
    };

    el.name.textContent = current.productTitle;
    el.variant.textContent = (current.variantTitle ? `${current.variantTitle} · ` : '') + 'Sold out';
    el.what.textContent = describe(current);
    if (current.image) {
      el.image.src = current.image;
      el.image.hidden = false;
    } else {
      el.image.hidden = true;
    }

    showStep('form');
    clearError();
    setBusy(false);

    if (typeof dialog.showModal === 'function') {
      if (!dialog.open) dialog.showModal();
    } else {
      dialog.setAttribute('open', '');
    }
    window.requestAnimationFrame(() => el.input.focus());
  }

  function close() {
    if (typeof dialog.close === 'function' && dialog.open) dialog.close();
    else dialog.removeAttribute('open');
  }

  // Capture phase, so a card's own click handlers (links, quick view) don't run first.
  document.addEventListener(
    'click',
    (event) => {
      const trigger = event.target.closest && event.target.closest('[data-notify-me]');
      if (!trigger) return;
      event.preventDefault();
      event.stopPropagation();
      open(trigger);
    },
    true
  );

  dialog.querySelectorAll('[data-notify-me-close]').forEach((button) => button.addEventListener('click', close));
  // A click on the backdrop lands on the <dialog> itself.
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog) close();
  });
  el.input.addEventListener('input', clearError);

  el.form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (busy || !current) return;

    const email = el.input.value.trim();
    if (!email) {
      showError("Enter your email so we can tell you when it's back.");
      return;
    }
    if (!EMAIL_PATTERN.test(email)) {
      showError("That email doesn't look right. Check it for typos.");
      return;
    }

    setBusy(true);
    const ok = await signUp(email, current);
    setBusy(false);

    if (!ok) {
      showError('Something went wrong. Please try again in a moment.');
      return;
    }

    remember(current.variantId);
    el.doneEmail.textContent = email;
    el.doneWhat.textContent = describe(current);
    showStep('done');
    const doneButton = el.stepDone.querySelector('[data-notify-me-close]');
    if (doneButton) doneButton.focus();
    document.dispatchEvent(
      new CustomEvent('notify-me:signed-up', { detail: { variantId: current.variantId, email } })
    );
  });

  /* ---------- Klaviyo ---------- */
  async function signUp(email, item) {
    const publicKey = dialog.dataset.publicKey;
    const listId = dialog.dataset.listId;
    if (!publicKey) {
      console.warn('[Notify Me] Add the Klaviyo public API key in theme settings > Notify Me (Klaviyo).');
      return false;
    }

    const profile = { data: { type: 'profile', attributes: { email } } };
    const requests = [
      klaviyoPost('back-in-stock-subscriptions', publicKey, {
        data: {
          type: 'back-in-stock-subscription',
          attributes: { channels: ['EMAIL'], profile },
          relationships: {
            variant: { data: { type: 'catalog-variant', id: `$shopify:::$default:::${item.variantId}` } },
          },
        },
      }),
    ];
    if (listId) {
      requests.push(
        klaviyoPost('subscriptions', publicKey, {
          data: {
            type: 'subscription',
            attributes: { custom_source: `Notify Me - ${item.source}`, profile },
            relationships: { list: { data: { type: 'list', id: listId } } },
          },
        })
      );
    } else {
      console.warn('[Notify Me] No Klaviyo list ID in theme settings, so sign-ups are not added to a list.');
    }

    const results = await Promise.allSettled(requests);
    results.forEach((result) => {
      if (result.status === 'rejected') console.warn('[Notify Me]', result.reason);
    });
    return results.some((result) => result.status === 'fulfilled');
  }

  async function klaviyoPost(endpoint, publicKey, body) {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS) : null;
    try {
      const response = await fetch(
        `https://a.klaviyo.com/client/${endpoint}?company_id=${encodeURIComponent(publicKey)}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/vnd.api+json',
            Accept: 'application/vnd.api+json',
            revision: KLAVIYO_REVISION,
          },
          body: JSON.stringify(body),
          signal: controller ? controller.signal : undefined,
        }
      );
      if (!response.ok) {
        let detail = '';
        try {
          detail = await response.text();
        } catch (error) {
          /* no body */
        }
        throw new Error(`Klaviyo ${endpoint} returned ${response.status} ${detail}`);
      }
      return true;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
})();
