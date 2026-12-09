/**
 * QueueBookingToken — QM-1 / P1 (Foundations)
 *
 * CONTRACT: HAMZAWE-QM1-QUEUE-MANAGEMENT-v1 §6.1 / §6.3(5) / §7.2.
 * Shared module for the booking token `bk`. Owned by P1; CONSUMED by P3 (board
 * entries) and P4 (stale-screen protection). Neither consumer owns it.
 *
 *   bk = first 24 hex chars of SHA-256 over slot_id, phone, calendar_event_id
 *
 * PURPOSE: detect that the booking behind a row changed between "the operator
 * saw it" and "the operator acts on it". The slot_id is reused after a
 * cancellation (F-02), so slot_id alone cannot tell patient A from patient B.
 *
 * INCLUDED : slot_id, phone, calendar_event_id.
 * EXCLUDED : status (so a repeated request after success is APPLIED_ALREADY and
 *            not CHANGED_BOOKING), reserved_until / reserved_until_unix,
 *            patient_name, sort_key, Reminder_sent and every other column.
 *
 * ENCODING: each field is length-prefixed ("<length>:<value>") and fields are
 * joined with '|' under a versioned tag, so no field value (including values
 * that contain '|' or ':' or digits) can shift a boundary: ("ab","c") and
 * ("a","bc") hash differently. The tag allows a future v2 without collisions.
 *
 * INPUT RULES (fail loudly, never produce a weak token):
 *  - `row` must be an object; slot_id must be a non-empty string/number.
 *  - phone and calendar_event_id may be missing/null/empty (a RESERVED row has
 *    no event yet) and are treated as ''. Numbers are read as their decimal
 *    text so a numeric phone cell and its text form agree.
 *  - any other field type (object, array, boolean) is rejected.
 * Errors are thrown as Error with code 'QUEUE_BOOKING_TOKEN_INVALID_ROW'. The
 * consumers (P3 toEntry, P4 mark) own the Result wrapping (CAS-008); a thrown
 * error there must fail that row/request closed.
 *
 * Layer: Application. Depends only on QueueCrypto. No storage, no Calendar.
 */
const QueueBookingToken = {
  TOKEN_LENGTH: 24,
  VERSION_TAG: 'QM1.bk.v1',

  _fail: function(reason) {
    var error = new Error('QueueBookingToken.compute: ' + reason);
    error.code = 'QUEUE_BOOKING_TOKEN_INVALID_ROW';
    throw error;
  },

  _field: function(name, value, required) {
    if (value === undefined || value === null) {
      if (required) QueueBookingToken._fail(name + ' is required');
      return '';
    }
    var type = typeof value;
    if (type !== 'string' && type !== 'number') {
      QueueBookingToken._fail(name + ' must be a string or a number');
    }
    var text = String(value);
    if (required && text === '') QueueBookingToken._fail(name + ' must not be empty');
    return text;
  },

  /**
   * @param {{slot_id: (string|number), phone: (string|number|null|undefined),
   *          calendar_event_id: (string|number|null|undefined)}} row
   * @returns {string} 24 lowercase hex characters
   */
  compute: function(row) {
    if (row === null || typeof row !== 'object') {
      QueueBookingToken._fail('row must be an object');
    }
    var parts = [
      QueueBookingToken._field('slot_id', row.slot_id, true),
      QueueBookingToken._field('phone', row.phone, false),
      QueueBookingToken._field('calendar_event_id', row.calendar_event_id, false)
    ];
    var material = QueueBookingToken.VERSION_TAG;
    for (var i = 0; i < parts.length; i++) {
      material += '|' + parts[i].length + ':' + parts[i];
    }
    return QueueCrypto.sha256Hex(material).substring(0, QueueBookingToken.TOKEN_LENGTH);
  }
};
