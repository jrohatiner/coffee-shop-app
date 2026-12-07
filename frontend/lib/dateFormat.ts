const orderDateFormatter = new Intl.DateTimeFormat(undefined, {
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  hour: 'numeric',
  minute: 'numeric',
  second: 'numeric',
})

const reportDayFormatter = new Intl.DateTimeFormat(undefined, {
  year: 'numeric',
  month: 'short',
  day: 'numeric',
  timeZone: 'UTC',
})

const reportMonthFormatter = new Intl.DateTimeFormat(undefined, {
  year: 'numeric',
  month: 'long',
  timeZone: 'UTC',
})

export function formatOrderDate(createdAt: string): string {
  const date = new Date(createdAt)
  if (Number.isNaN(date.getTime())) {
    return 'Invalid Date'
  }
  return orderDateFormatter.format(date)
}

export function formatReportDate(
  createdAt?: string,
  reportType?: string
): string {
  if (!createdAt) {
    return ''
  }
  const date = new Date(createdAt)
  if (Number.isNaN(date.getTime())) {
    return 'Invalid Date'
  }
  const normalizedType = reportType?.toLowerCase()
  if (normalizedType === 'monthly') {
    return reportMonthFormatter.format(date)
  }
  const formattedDay = reportDayFormatter.format(date)
  if (normalizedType === 'weekly') {
    return `Week of ${formattedDay}`
  }
  return formattedDay
}
