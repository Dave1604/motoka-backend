import * as response from '../utils/responses.js';
import { paymentResponse } from './payment/payment-response.util.js';
import { logError } from '../utils/logger.js';
import { TerminalError } from '../services/courier/terminal.service.js';
import {
  getShipmentForOrder,
  ShipmentError,
} from '../services/courier/shipment.service.js';
import {
  getDeliveryProgressForOrder,
  getDeliveryProgressForGuestOrder,
  loadGuestOrder,
} from '../services/courier/deliveryProgress.service.js';
import { getOrderByNumber } from '../services/payment/order.service.js';

function mapError(res, error, usePaymentShape = false) {
  const reply = usePaymentShape ? paymentResponse : response;
  if (
    error instanceof TerminalError ||
    error instanceof ShipmentError
  ) {
    const status = error.statusCode || 400;
    if (status === 404) return reply.notFound(res, error.message);
    return reply.error(res, error.message, status);
  }
  logError('[Delivery] unexpected error', { error: error.message, stack: error.stack });
  return reply.serverError(res, 'Delivery service is temporarily unavailable');
}

export const userTrackOrderHandler = async (req, res) => {
  try {
    const { orderNumber } = req.params;
    const order = await getOrderByNumber(orderNumber);
    if (!order) return paymentResponse.notFound(res, 'Order not found');
    if (order.user_id !== req.user.id) return paymentResponse.forbidden(res, 'Unauthorized');
    const payload = await getDeliveryProgressForOrder(order);
    return paymentResponse.success(res, payload, 'Tracking retrieved');
  } catch (error) {
    return mapError(res, error, true);
  }
};

export const guestTrackOrderHandler = async (req, res) => {
  try {
    const { orderId } = req.params;
    const token = String(req.query.token || '').trim();
    if (!token) {
      return response.notFound(res, 'Order not found');
    }
    const guestOrder = await loadGuestOrder(orderId);
    if (!guestOrder || guestOrder.receipt_token !== token) {
      return response.notFound(res, 'Order not found');
    }
    const payload = await getDeliveryProgressForGuestOrder(guestOrder);
    return response.success(res, payload, 'Tracking retrieved');
  } catch (error) {
    return mapError(res, error, false);
  }
};

export const adminTrackShipmentHandler = async (req, res) => {
  try {
    const { orderNumber } = req.params;
    const order = await getOrderByNumber(orderNumber);
    if (order) {
      const payload = await getDeliveryProgressForOrder(order, { includeLabel: true });
      return response.success(res, payload, 'Tracking retrieved');
    }
    const shipment = await getShipmentForOrder({ orderNumber });
    if (!shipment) {
      return response.success(res, { shipment: null, tracking: null, progress: null }, 'No shipment yet');
    }
    const guestOrder = shipment.guest_order_id
      ? await loadGuestOrder(shipment.guest_order_id)
      : null;
    if (guestOrder) {
      const payload = await getDeliveryProgressForGuestOrder(guestOrder, { includeLabel: true });
      return response.success(res, payload, 'Tracking retrieved');
    }
    return response.success(res, { shipment, tracking: null, progress: null }, 'Tracking retrieved');
  } catch (error) {
    return mapError(res, error, false);
  }
};
