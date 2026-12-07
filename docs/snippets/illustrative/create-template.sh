# Illustrative: shows the shape of the call. Replace the placeholders for your project.
curl -X POST "<gateway-url>/@<project-slug>/extensions/infobip/api/email/templates" \
  -H "Authorization: Bearer <operator-token>" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "appointment-reminder",
    "subject": "Your appointment",
    "preheader": "Details inside",
    "from": "<configured-sender-address>",
    "html": "<p>Hello {{name}}, your appointment is confirmed.</p>"
  }'
