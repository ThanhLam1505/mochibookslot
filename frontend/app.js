const form = document.querySelector('#bookingForm');
const submitButton = document.querySelector('#submitButton');
const messageBox = document.querySelector('#messageBox');
const billInput = document.querySelector('#bill');
const uploadHint = document.querySelector('#uploadHint');
const bookingDateInput = document.querySelector('#bookingDate');
const dateStrip = document.querySelector('#dateStrip');
const timeSlotGrid = document.querySelector('#timeSlotGrid');
const selectedTimeText = document.querySelector('#selectedTimeText');
const priceEstimateText = document.querySelector('#priceEstimateText');
const startTimeInput = document.querySelector('#startTime');
const endTimeInput = document.querySelector('#endTime');
const preferredTimeInput = document.querySelector('#preferredTime');
const priceEstimateInput = document.querySelector('#priceEstimate');

const dateWindowDays = 30;
const weekdayLabels = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const fallbackSchedule = {
  startHour: 18,
  endHour: 23,
  maxSlotPerHour: 3,
  timePoints: [18, 19, 20, 21, 22, 23].map((hour) => ({ hour, label: `${hour}h` })),
  segments: [18, 19, 20, 21, 22].map((hour) => ({ hour, label: `${hour}h-${hour + 1}h` })),
  rates: [
    { id: 'solo', label: '1 người', pricePerHour: 30000, display: '30k VND / giờ' },
    { id: 'team', label: 'Team', pricePerHour: 60000, display: '60k VND / giờ' }
  ]
};

let schedule = fallbackSchedule;
let availability = [];
let startHour = null;
let endHour = null;

initDatePicker();
loadOptions();

bookingDateInput.addEventListener('change', async () => {
  resetTimeSelection();
  renderDatePicker();
  await loadAvailability();
});

document.querySelectorAll('input[name="bookingMode"]').forEach((input) => {
  input.addEventListener('change', updateScheduleInputs);
});

billInput.addEventListener('change', () => {
  const file = billInput.files?.[0];
  uploadHint.textContent = file
    ? `${file.name} - ${formatBytes(file.size)}`
    : 'Bắt buộc, hỗ trợ JPG, PNG, WEBP, GIF';
});

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  hideMessage();

  if (!bookingDateInput.value) {
    showMessage('Vui lòng chọn ngày book.', 'error');
    return;
  }

  if (startHour === null || endHour === null) {
    showMessage('Vui lòng tick ít nhất một khung giờ.', 'error');
    return;
  }

  if (!isRangeAvailable(startHour, endHour)) {
    showMessage('Khung giờ đã có đoạn đủ 3 slot. Vui lòng chọn khung khác.', 'error');
    return;
  }

  if (!billInput.files?.length) {
    showMessage('Vui lòng tải lên ảnh bill.', 'error');
    return;
  }

  updateScheduleInputs();

  if (!form.checkValidity()) {
    form.reportValidity();
    return;
  }

  submitButton.disabled = true;
  submitButton.querySelector('span').textContent = 'Đang gửi...';

  try {
    const response = await fetch('/api/bookings', {
      method: 'POST',
      body: new FormData(form)
    });
    const result = await response.json();

    if (!response.ok || !result.ok) {
      throw new Error(result.message || 'Không gửi được booking.');
    }

    form.reset();
    uploadHint.textContent = 'Bắt buộc, hỗ trợ JPG, PNG, WEBP, GIF';
    initDatePicker();
    resetTimeSelection();
    await loadAvailability();
    showMessage(`${result.message} Mã booking: ${result.bookingId}`, 'success');
  } catch (error) {
    showMessage(error.message || 'Có lỗi xảy ra. Vui lòng thử lại.', 'error');
  } finally {
    submitButton.disabled = false;
    submitButton.querySelector('span').textContent = 'Gửi booking';
  }
});

async function loadOptions() {
  try {
    const response = await fetch('/api/options', { headers: { Accept: 'application/json' } });
    const result = await response.json();
    if (!response.ok || !result.ok) {
      throw new Error('Không tải được lịch book.');
    }
    schedule = normalizeSchedule(result.schedule || fallbackSchedule);
    await loadAvailability();
  } catch {
    schedule = fallbackSchedule;
    availability = buildEmptyAvailability();
    renderTimePicker();
    showMessage('Không tải được lịch book. Vui lòng tải lại trang.', 'error');
  }
}

async function loadAvailability() {
  if (!bookingDateInput.value) {
    availability = buildEmptyAvailability();
    renderTimePicker();
    return;
  }

  try {
    const response = await fetch(`/api/availability?date=${encodeURIComponent(bookingDateInput.value)}`, {
      headers: { Accept: 'application/json' }
    });
    const result = await response.json();
    if (!response.ok || !result.ok) {
      throw new Error(result.message || 'Không tải được lịch trống.');
    }
    schedule = normalizeSchedule(result.schedule || schedule);
    availability = Array.isArray(result.segments) ? result.segments : buildEmptyAvailability();
  } catch {
    availability = buildEmptyAvailability();
    showMessage('Không tải được lịch trống. Vui lòng thử lại.', 'error');
  }

  renderTimePicker();
}

function renderDatePicker() {
  dateStrip.innerHTML = '';

  const today = getLocalDateStart(new Date());
  for (let index = 0; index < dateWindowDays; index += 1) {
    const date = addDays(today, index);
    const value = toDateInputValue(date);
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'date-pill';
    button.dataset.date = value;
    button.setAttribute('aria-pressed', String(value === bookingDateInput.value));
    if (date.getDay() === 0 || date.getDay() === 6) {
      button.classList.add('is-weekend');
    }
    button.innerHTML = `
      <span class="date-pill-month">${String(date.getMonth() + 1).padStart(2, '0')}</span>
      <span class="date-pill-day">${weekdayLabels[date.getDay()]}</span>
      <span class="date-pill-date">${String(date.getDate()).padStart(2, '0')}</span>
    `;

    if (value === bookingDateInput.value) {
      button.classList.add('is-selected');
    }

    button.addEventListener('click', () => selectBookingDate(value));
    dateStrip.append(button);
  }
}

function renderTimePicker() {
  timeSlotGrid.innerHTML = '';

  for (const segment of availability) {
    const button = document.createElement('button');
    const isSelected = isSegmentSelected(segment.hour);
    button.type = 'button';
    button.className = 'time-slot';
    button.dataset.hour = String(segment.hour);
    button.disabled = Boolean(segment.full);
    button.setAttribute('aria-pressed', String(isSelected));
    button.innerHTML = `
      <strong>${escapeHtml(segment.label || formatHourRange(segment.hour))}</strong>
      <span>${segment.full ? 'Đã đủ 3 slot' : `${segment.booked}/${schedule.maxSlotPerHour} slot`}</span>
    `;

    if (isSelected) {
      button.classList.add('is-selected');
    }
    if (segment.full) {
      button.classList.add('is-full');
    }

    button.addEventListener('click', () => handleTimeSlotClick(segment.hour));
    timeSlotGrid.append(button);
  }

  updateScheduleInputs();
}

async function selectBookingDate(value) {
  if (bookingDateInput.value === value) {
    return;
  }

  bookingDateInput.value = value;
  resetTimeSelection();
  renderDatePicker();
  await loadAvailability();
}

function handleTimeSlotClick(hour) {
  hideMessage();

  const segment = availability.find((item) => item.hour === hour);
  if (!segment || segment.full) {
    return;
  }

  if (startHour === null || endHour === null) {
    setTimeRange(hour, hour + 1);
    return;
  }

  if (isSegmentSelected(hour)) {
    handleSelectedSegmentClick(hour);
    return;
  }

  const nextStart = Math.min(startHour, hour);
  const nextEnd = Math.max(endHour, hour + 1);

  if (!isRangeAvailable(nextStart, nextEnd)) {
    showMessage('Khoảng giờ này có đoạn đã đủ 3 slot. Vui lòng chọn khoảng khác.', 'error');
    return;
  }

  setTimeRange(nextStart, nextEnd);
}

function handleSelectedSegmentClick(hour) {
  const duration = endHour - startHour;
  if (duration <= 1) {
    resetTimeSelection();
    renderTimePicker();
    return;
  }

  if (hour === startHour) {
    setTimeRange(startHour + 1, endHour);
    return;
  }

  if (hour === endHour - 1) {
    setTimeRange(startHour, endHour - 1);
    return;
  }

  setTimeRange(hour, hour + 1);
}

function setTimeRange(start, end) {
  if (!isRangeAvailable(start, end)) {
    showMessage('Khoảng giờ này có đoạn đã đủ 3 slot. Vui lòng chọn khoảng khác.', 'error');
    return;
  }

  startHour = start;
  endHour = end;
  renderTimePicker();
}

function isSegmentSelected(hour) {
  return startHour !== null && endHour !== null && hour >= startHour && hour < endHour;
}

function isRangeAvailable(start, end) {
  if (!Number.isInteger(start) || !Number.isInteger(end) || end <= start) {
    return false;
  }

  return availability
    .filter((segment) => segment.hour >= start && segment.hour < end)
    .every((segment) => !segment.full);
}

function updateScheduleInputs() {
  if (startHour === null || endHour === null) {
    startTimeInput.value = '';
    endTimeInput.value = '';
    preferredTimeInput.value = '';
    priceEstimateInput.value = '';
    selectedTimeText.textContent = 'Chọn ngày và tick khung giờ';
    priceEstimateText.textContent = '0 VND';
    return;
  }

  const duration = endHour - startHour;
  const mode = getSelectedBookingMode();
  const price = duration * getRate(mode);
  const valueLabel = `${bookingDateInput.value} ${startHour}h-${endHour}h`;
  const displayLabel = `${formatDisplayDate(bookingDateInput.value)} ${startHour}h-${endHour}h`;

  startTimeInput.value = String(startHour);
  endTimeInput.value = String(endHour);
  preferredTimeInput.value = valueLabel;
  priceEstimateInput.value = formatVnd(price);
  selectedTimeText.textContent = `${displayLabel} (${duration} giờ)`;
  priceEstimateText.textContent = formatVnd(price);
}

function resetTimeSelection() {
  startHour = null;
  endHour = null;
  updateScheduleInputs();
}

function getSelectedBookingMode() {
  return document.querySelector('input[name="bookingMode"]:checked')?.value || 'solo';
}

function getRate(mode) {
  return schedule.rates.find((rate) => rate.id === mode)?.pricePerHour || 30000;
}

function initDatePicker() {
  const today = toDateInputValue(new Date());
  bookingDateInput.min = today;
  if (!bookingDateInput.value || bookingDateInput.value < today) {
    bookingDateInput.value = today;
  }
  renderDatePicker();
}

function buildEmptyAvailability() {
  return schedule.segments.map((segment) => ({
    ...segment,
    booked: 0,
    remaining: schedule.maxSlotPerHour,
    full: false
  }));
}

function normalizeSchedule(nextSchedule) {
  const normalized = nextSchedule || fallbackSchedule;
  if (Array.isArray(normalized.segments) && normalized.segments.length) {
    return {
      ...fallbackSchedule,
      ...normalized,
      rates: Array.isArray(normalized.rates) ? normalized.rates : fallbackSchedule.rates
    };
  }

  const start = normalized.startHour || fallbackSchedule.startHour;
  const end = normalized.endHour || fallbackSchedule.endHour;
  return {
    ...fallbackSchedule,
    ...normalized,
    segments: Array.from({ length: end - start }, (_, index) => {
      const hour = start + index;
      return { hour, label: formatHourRange(hour) };
    })
  };
}

function formatHourRange(hour) {
  return `${hour}h-${hour + 1}h`;
}

function formatDisplayDate(value) {
  const date = parseDateInputValue(value);
  if (!date) {
    return value;
  }
  return new Intl.DateTimeFormat('vi-VN', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric'
  }).format(date);
}

function parseDateInputValue(value) {
  const match = String(value || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) {
    return null;
  }
  return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
}

function getLocalDateStart(date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

function addDays(date, days) {
  const nextDate = new Date(date);
  nextDate.setDate(nextDate.getDate() + days);
  return nextDate;
}

function toDateInputValue(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function showMessage(message, type) {
  messageBox.textContent = message;
  messageBox.className = `message-box is-visible is-${type}`;
}

function hideMessage() {
  messageBox.className = 'message-box';
  messageBox.textContent = '';
}

function formatBytes(bytes) {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function formatVnd(value) {
  return `${Number(value || 0).toLocaleString('vi-VN')} VND`;
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
