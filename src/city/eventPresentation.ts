import eventInput from "../../data/events.v1.json";
import verificationInput from "../../data/event-verifications.v1.json";
import { readCatalog } from "../catalog/runtime";
import { validateEventDataset, type EventRecord } from "../events/model";
import {
  eventFieldLabel,
  getEventVerification,
  validateEventVerificationDataset,
  type EventVerificationDataset,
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
let verification: EventVerificationDataset | null | undefined;
/** 可复用页面已校验的完整演出主档；切换主档时重新核验，不能传筛选后的子集。 */
export function checkedEventRecord(
  event: EventRecord,
  checkedEvents?: readonly EventRecord[],
) {
  if (verification === undefined || checkedSource !== checkedEvents) {
    const events = checkedEvents ?? readCheckedEvents();
    const result = events
      ? validateEventVerificationDataset(verificationInput, events)
      : null;
    checkedSource = checkedEvents;
    verification = result?.valid ? result.data : null;
  }
  return verification
    ? getEventVerification(verification, event.id)
    : undefined;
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
