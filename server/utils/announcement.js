import sanitizeHtml from 'sanitize-html'

export function sanitizeAnnouncementHtml(html = '') {
  return sanitizeHtml(String(html || ''), {
    allowedTags: ['p', 'strong', 'b', 'em', 'i', 'u', 's', 'a', 'span', 'br'],
    allowedAttributes: {
      a: ['href', 'target', 'rel'],
      span: ['style'],
      p: ['style']
    },
    allowedSchemes: ['http', 'https'],
    allowedSchemesAppliedToAttributes: ['href'],
    allowedStyles: {
      '*': {
        color: [/.*/],
        'background-color': [/.*/],
        'font-size': [/.*/],
        'font-weight': [/.*/],
        'text-align': [/.*/]
      }
    },
    transformTags: {
      a: sanitizeHtml.simpleTransform('a', { rel: 'noopener noreferrer', target: '_blank' })
    }
  })
}
