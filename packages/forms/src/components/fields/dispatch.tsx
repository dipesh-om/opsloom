"use client";

// Routes a FormField to its widget by type (shared by FormRenderer and group rows).
import { TextField } from "./text-field";
import { NumberField } from "./number-field";
import { DateField } from "./date-field";
import { ChoiceField } from "./choice-field";
import { FileField } from "./file-field";
import { MemberField } from "./member-field";
import { LinkField } from "./link-field";
import { DisplayField } from "./display-field";
import { PanelField } from "./panel-field";
import { GroupField } from "./group-field";
import { PhoneField } from "./phone-field";
import { UrlField } from "./url-field";
import { DateTimeField } from "./datetime-field";
import { ComputedField } from "./computed-field";
import { VerificationField } from "./verification-field";
import { LocationField } from "./location-field";
import { PhotoChecklistField } from "./photo-checklist-field";
import type { FieldWidgetProps } from "../types";

export function FieldWidget(props: FieldWidgetProps) {
  switch (props.field.type) {
    case "text":
    case "textarea":
    case "email":
      return <TextField {...props} />;
    case "number":
    case "currency":
      return <NumberField {...props} />;
    case "date":
      return <DateField {...props} />;
    case "select":
    case "multiselect":
    case "checkbox":
      return <ChoiceField {...props} />;
    case "file":
      return <FileField {...props} />;
    case "member":
      return <MemberField {...props} />;
    case "link":
      return <LinkField {...props} />;
    case "group":
      return <GroupField {...props} />;
    case "display":
      return <DisplayField {...props} />;
    case "panel":
      return <PanelField {...props} />;
    case "phone":
      return <PhoneField {...props} />;
    case "url":
      return <UrlField {...props} />;
    case "datetime":
      return <DateTimeField {...props} />;
    case "computed":
      return <ComputedField {...props} />;
    case "verification":
      return <VerificationField {...props} />;
    case "location":
      return <LocationField {...props} />;
    case "photo_checklist":
      return <PhotoChecklistField {...props} />;
    default:
      return null;
  }
}
