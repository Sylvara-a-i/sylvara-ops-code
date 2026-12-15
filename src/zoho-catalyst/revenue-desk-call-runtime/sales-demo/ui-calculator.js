'use strict';

// This script runs only on the sample page. The controls have no submit
// target or names. Keep the amounts in the current document only.
(() => {
  const cost = document.getElementById('monthly-cost');
  const contribution = document.getElementById('job-contribution');
  const result = document.getElementById('job-count');
  const reset = document.getElementById('clear-estimate');

  function cents(value) {
    const amount = value.trim();
    if (!/^(?:[0-9]{1,12}(?:\.[0-9]{1,2})?|\.[0-9]{1,2})$/.test(amount)) return null;
    const [dollars, fraction = ''] = amount.split('.');
    return BigInt(dollars || '0') * 100n + BigInt(fraction.padEnd(2, '0'));
  }

  function update() {
    const monthly = cents(cost.value);
    const perJob = cents(contribution.value);
    if (!cost.value.trim() || !contribution.value.trim()) {
      result.textContent = 'Enter both amounts to estimate the number of extra jobs.';
    } else if (monthly === null || perJob === null) {
      result.textContent = 'Use dollars and up to two decimal places, without currency symbols or commas.';
    } else if (perJob === 0n) {
      result.textContent = 'Contribution per job must be greater than zero.';
    } else {
      // Integer ceiling avoids adding an extra job on a cent-exact boundary.
      const jobs = (monthly + perJob - 1n) / perJob;
      result.textContent = jobs + (jobs === 1n ? ' extra paid job' : ' extra paid jobs') + ' per month';
    }
  }

  function clear() {
    cost.value = '';
    contribution.value = '';
    update();
  }

  cost.addEventListener('input', update);
  contribution.addEventListener('input', update);
  reset.addEventListener('click', clear);
  window.addEventListener('pagehide', clear);
  window.addEventListener('pageshow', clear);
  document.addEventListener('visibilitychange', () => { if (document.hidden) clear(); });
  clear();
  document.getElementById('estimate').hidden = false;
})();
