/**
 * IdGenerator
 * ينشئ هويات كيانات النظام (CAS-007، CAS-009).
 * الهوية لا تحمل أي معنى، ولا تُشتق من تاريخ/وقت/رقم صف/قاعدة بيانات.
 */
const IdGenerator = {
  generateSlotId() {
    return 'SLT_' + ULID.generate();
  },
  generateConversationId() {
    return 'CONV_' + ULID.generate();
  },
  generateAppointmentId() {
    return 'APT_' + ULID.generate();
  },
  generateScheduleChangeId() {
    return 'SCH_' + ULID.generate();
  },
  generateScheduleCommandId() {
    return 'SCMD_' + ULID.generate();
  },
  /**
   * M4-F — durable disruption proposal identity. Immutable for the whole
   * lifecycle of one proposal and never reused for a later disruption.
   */
  generateDisruptionProposalId() {
    return 'DSP_' + ULID.generate();
  },
  /**
   * Telegram gateway contract (T2) — durable identity of one
   * (phone <-> channel address) binding row. Carries no meaning and is
   * never reused.
   */
  generateChannelBindingId() {
    return 'CBND_' + ULID.generate();
  },
  /** Patient rescheduling operation identity (opaque, not a lifecycle journal). */
  generatePatientRescheduleOperationId() {
    return 'RSC_' + ULID.generate();
  }
};
