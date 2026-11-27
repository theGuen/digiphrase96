/** Win95-style message box replacing window.confirm(). Resolves true for OK, false for Cancel / Esc. */
export function confirmBox(message: string, opts: { title?: string; ok?: string; cancel?: string } = {}): Promise<boolean> {
  return new Promise((resolve) => {
    const dlg = document.createElement('dialog');
    dlg.className = 'msgbox';
    const esc = (s: string) => s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]!);
    dlg.innerHTML = `
      <div class="titlebar"><span>${esc(opts.title ?? "DigiPhrase '96")}</span></div>
      <div class="msgbody">
        <svg class="msgicon" viewBox="0 0 32 32" aria-hidden="true"><path d="M16 2 30 29H2z" fill="#ffff00" stroke="#000" stroke-width="1.5" stroke-linejoin="round"/><rect x="14.5" y="11" width="3" height="10" fill="#000"/><rect x="14.5" y="23" width="3" height="3" fill="#000"/></svg>
        <p>${esc(message)}</p>
      </div>
      <div class="msgbtns"><button class="ok">${esc(opts.ok ?? 'OK')}</button><button class="cancel">${esc(opts.cancel ?? 'Cancel')}</button></div>`;
    let result = false;
    dlg.querySelector('.ok')!.addEventListener('click', () => { result = true; dlg.close(); });
    dlg.querySelector('.cancel')!.addEventListener('click', () => dlg.close());
    dlg.addEventListener('close', () => { dlg.remove(); resolve(result); });
    dlg.addEventListener('keydown', (e) => e.stopPropagation()); // pad keys must not leak through while the box is open
    document.body.append(dlg);
    dlg.showModal();
    (dlg.querySelector('.cancel') as HTMLButtonElement).focus(); // the safe choice has focus
  });
}
