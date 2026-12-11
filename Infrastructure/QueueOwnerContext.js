/**
 * QueueOwnerContext — QM-1 / P1 (Foundations)
 *
 * CONTRACT: HAMZAWE-QM1-QUEUE-MANAGEMENT-v1 §6.1 / §6.5(5) / §7.2.
 * Named per §14.4 (T-1) (OwnerContext → QueueOwnerContext).
 *
 * isOwnerContext() answers one question: is the code running on behalf of the
 * deployment owner? It is true only when the ACTIVE user's e-mail is non-empty
 * and equals the EFFECTIVE user's e-mail (the account the script executes as).
 *
 * Fail-closed: anything unexpected (empty value, different account, a
 * non-string, an exception from Session) returns false. Two EMPTY e-mails are
 * never "equal". For an anonymous web visitor the active e-mail is empty, so
 * the answer is false.
 *
 * INTENDED USE: owner-only functions that the owner runs from the Apps Script
 * editor (contract 10.2). In a web app that executes as the deploying user the
 * platform may report an EMPTY active e-mail even to the owner's own browser
 * (documented platform behaviour, not tested here: contract experiment E2), in
 * which case the answer is false. That is the safe direction; nothing in this
 * module tries to work around it.
 *
 * Layer: Infrastructure (the only layer that may touch Apps Script services).
 * Returns a plain boolean by contract (§7.2): it is a guard predicate, not a
 * working function that can fail.
 */
const QueueOwnerContext = {
  isOwnerContext: function() {
    try {
      var active = Session.getActiveUser().getEmail();
      var effective = Session.getEffectiveUser().getEmail();
      if (typeof active !== 'string' || typeof effective !== 'string') return false;
      active = active.trim().toLowerCase();
      effective = effective.trim().toLowerCase();
      if (active === '' || effective === '') return false;
      return active === effective;
    } catch (e) {
      return false;
    }
  }
};
