// Switch between member credentials and guest access without clearing input.

// 1. Form elements ----------------------------------------------------------

const form = document.getElementById('login-form');
const toggleButton = document.getElementById('toggle-mode');
const submitButton = document.getElementById('submit-btn');
const memberFields = document.getElementById('credentials-fields');
const guestFields = document.getElementById('guest-fields');
const guestNameInput = guestFields?.querySelector('#guest-name');

// 2. Field visibility and submission ---------------------------------------

function setGroupActive(group, active) {
  if (!group) return;
  group.hidden = !active;
  for (const input of group.querySelectorAll('input')) {
    input.disabled = !active;
  }
}

// 3. Field-error helpers ----------------------------------------------------

// Mirrors the markup Django renders for member field errors:
//   <p class="field-error">...</p>
// placed right after the input, so it inherits the same styling.
function showFieldError(input, message) {
  if (!input) return;

  let error = input.parentElement.querySelector('.field-error');
  if (!error) {
    error = document.createElement('p');
    error.className = 'field-error';
    input.insertAdjacentElement('afterend', error);
  }
  error.textContent = message;

  input.classList.add('is-invalid');
  input.setAttribute('aria-invalid', 'true');
}

function clearFieldError(input) {
  if (!input) return;

  input.parentElement.querySelector('.field-error')?.remove();
  input.classList.remove('is-invalid');
  input.removeAttribute('aria-invalid');
}

// 4. Mode switching ---------------------------------------------------------

let guestMode = false;

function toggleLoginMode() {
  guestMode = !guestMode;

  form.action = guestMode
    ? form.dataset.guestAction
    : form.dataset.loginAction;

  setGroupActive(memberFields, !guestMode);
  setGroupActive(guestFields, guestMode);

  if (submitButton) {
    submitButton.textContent = guestMode ? 'ورود مهمان' : 'ورود به اتاق';
  }

  toggleButton.textContent = guestMode ? 'بازگشت' : 'ورود مهمان';
  toggleButton.setAttribute('aria-pressed', String(guestMode));

  clearFieldError(guestNameInput);

  const activeGroup = guestMode ? guestFields : memberFields;
  activeGroup?.querySelector('input')?.focus();
}

if (form && toggleButton) {
  toggleButton.addEventListener('click', toggleLoginMode);
}

// 5. Guest name validation --------------------------------------------------

// Clear the error as soon as the user starts typing, so the message
// disappears the moment they fix it.
if (guestNameInput) {
  guestNameInput.addEventListener('input', () => clearFieldError(guestNameInput));
}

if (form) {
  form.addEventListener('submit', (event) => {
    if (!guestMode) return;

    const value = guestNameInput?.value.trim() ?? '';

    if (!value) {
      event.preventDefault();
      showFieldError(guestNameInput, 'لطفا نام و نام خانوادگی خود را وارد کنید.');
      guestNameInput?.focus();
      return;
    }

    if (value.length > 30) {
      event.preventDefault();
      showFieldError(guestNameInput, 'نام نباید بیشتر از ۳۰ کاراکتر باشد.');
      guestNameInput?.focus();
    }
  });
}
