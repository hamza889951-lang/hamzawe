/**
 * Shared patient-only interactive button IDs → canonical application inputs.
 *
 * These identifiers are HAMZAWE-owned interaction tokens, not provider
 * payload formats. Channel adapters may use this bounded map for patient
 * actions; doctor/admin intents deliberately remain WhatsApp-only.
 */
const PatientInteractiveIntentMap = Object.freeze({
  HAMZAWE_CONFIRM: '1',
  HAMZAWE_CHANGE: '2',
  HAMZAWE_CANCEL: '3',
  HAMZAWE_DECLINE: '2',
  HAMZAWE_START_BOOKING: 'START_BOOKING',
  RESCHEDULE_NEAREST: 'RESCHEDULE_NEAREST',
  RESCHEDULE_THIS_WEEK: 'RESCHEDULE_THIS_WEEK',
  RESCHEDULE_NEXT_WEEK: 'RESCHEDULE_NEXT_WEEK',
  RESCHEDULE_CUSTOM_DATE: 'RESCHEDULE_CUSTOM_DATE',
  RESCHEDULE_SELECT_DATE: 'RESCHEDULE_SELECT_DATE',
  RESCHEDULE_NEXT_PAGE: 'RESCHEDULE_NEXT_PAGE',
  RESCHEDULE_PREVIOUS_PAGE: 'RESCHEDULE_PREVIOUS_PAGE',
  RESCHEDULE_CONFIRM: 'RESCHEDULE_CONFIRM',
  RESCHEDULE_BACK: 'RESCHEDULE_BACK',
  RESCHEDULE_CANCEL: 'RESCHEDULE_CANCEL'
});
