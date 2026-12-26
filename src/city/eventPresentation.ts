import eventInput from "../../data/events.v1.json";
import verificationInput from "../../data/event-verifications.v1.json";
import { readCatalog } from "../catalog/runtime";
import { validateEventDataset, type EventRecord } from "../events/model";
import {
  eventFieldLabel,
  validateEventVerificationDataset,
  type EventVerificationRecord,
  type VerificationField,
} from "../events/verification";

function readCheckedEvents(): readonly EventRecord[] | null {
  const catalog = readCatalog();
  const events = validateEventDataset(
    eventInput,
    catalog.valid ? catalog.data.groups.map((group) => group.id) : [],
  );
  return events.valid ? events.data.events : null;
}

let checkedSource: readonly EventRecord[] | undefined;
let verification: ReadonlyMap<string, EventVerificationRecord> | undefined;
/** 行程与关注只复用同一份完整主档的核验结果。换源重新核验，失败时不沿用上一版。 */
export function checkedVerificationIndex(
  checkedEvents?: readonly EventRecord[],
) {
  if (verification === undefined || checkedSource !== checkedEvents) {
    const events = checkedEvents ?? readCheckedEvents();
    const result = events
      ? validateEventVerificationDataset(verificationInput, events)
      : null;
    verification = new Map(
      result?.valid ? result.data.records.map((r) => [r.eventId, r]) : [],
    );
    checkedSource = checkedEvents;
  }
  return verification;
}

export function checkedEventRecord(
  event: EventRecord,
  checkedEvents?: readonly EventRecord[],
) {
  return checkedVerificationIndex(checkedEvents).get(event.id);
}

export function presentedEventField(
  event: EventRecord,
  field: VerificationField,
  checkedEvents?: readonly EventRecord[],
): string {
  return eventFieldLabel(
    event,
    checkedEventRecord(event, checkedEvents),
    field,
  );
}
