// Progressive enhancements for the sign-in forms (the pages work without this file):
// a show/hide toggle on password fields and a busy state on submit (no double submits).
document.addEventListener("DOMContentLoaded", () => {
  for (const toggle of document.querySelectorAll("[data-password-toggle]")) {
    const input = document.getElementById(toggle.getAttribute("aria-controls"));
    if (!input) continue;
    toggle.hidden = false;
    toggle.addEventListener("click", () => {
      const show = input.type === "password";
      input.type = show ? "text" : "password";
      toggle.setAttribute("aria-pressed", String(show));
      toggle.setAttribute("aria-label", show ? toggle.dataset.hide : toggle.dataset.show);
    });
  }
  for (const form of document.forms) {
    form.addEventListener("submit", () => {
      const button = form.querySelector('button[type="submit"]');
      if (!button) return;
      // Deferred so the submit itself still carries the button.
      setTimeout(() => {
        button.disabled = true;
        button.setAttribute("aria-busy", "true");
        if (button.dataset.busy) button.textContent = button.dataset.busy;
      });
    });
  }
});
