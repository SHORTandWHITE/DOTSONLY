// Email links do nothing on a computer with no email app, so there they open a new Gmail message. Phones keep their own app.
if (matchMedia('(hover: hover) and (pointer: fine)').matches) {
  for (const link of document.querySelectorAll('a[href^="mailto:"]')) {
    link.href = 'https://mail.google.com/mail/?view=cm&fs=1&to=' + link.textContent;
    link.target = '_blank';
    link.rel = 'noreferrer';
  }
}
